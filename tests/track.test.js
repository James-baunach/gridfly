import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSrt, parseCsv, parseKmlTrack, parseGpx, parseTrackText, framesToTrack, photosToTrack, joinTracks,
  cleanTrack, findLoop, simplify, makePerimeter, fireKml, perimeterFileName, makeProjection, ACRE_M2,
  trimLegs, chainPieces, ringStats, lineLength, dist,
} from '../web/js/track.js';

// A flight like a perimeter run: launch 900 m south of a fire, fly north to it, circle it once
// (radius 400 m, a little overlap at the end), then fly home. Points every ~5 m, one a second.
const C = { lat: 38.2, lon: -84.5 };
const mPerDegLat = 111000, mPerDegLon = 111000 * Math.cos(C.lat * Math.PI / 180);
const at = (x, y) => ({ lat: C.lat + y / mPerDegLat, lon: C.lon + x / mPerDegLon });
function flight() {
  const pts = [];
  for (let y = -900; y <= -400; y += 5) pts.push(at(0, y));                       // out leg
  for (let a = 0; a <= 2 * Math.PI + 0.1; a += 5 / 400) pts.push(at(400 * Math.sin(a), -400 * Math.cos(a))); // the loop
  for (let y = -400; y >= -900; y -= 5) pts.push(at(1, y));                       // back leg
  const t0 = Date.UTC(2026, 11, 4, 19, 5, 0);
  return pts.map((p, i) => ({ ...p, t: t0 + i * 1000 }));
}

test('finds the loop and leaves out the legs to and from it', () => {
  const pts = flight();
  const loop = findLoop(pts);
  assert.equal(loop.closed, true);
  const per = makePerimeter(pts, loop.start, loop.end);
  const circle = Math.PI * 400 * 400;
  assert.ok(Math.abs(per.areaM2 - circle) / circle < 0.02, `area ${per.areaM2} vs ${circle}`);
  assert.ok(Math.abs(per.lengthM - 2 * Math.PI * 400) < 60, `length ${per.lengthM}`);
  // No point of the perimeter is on the out or back legs (more than 50 m outside the circle).
  const proj = makeProjection(C.lat, C.lon);
  for (const p of per.ring) {
    const [x, y] = proj.toXY(p.lat, p.lon);
    assert.ok(Math.hypot(x, y) < 450, `point ${Math.hypot(x, y)} m from the centre`);
  }
  assert.ok(per.ring.length < pts.length / 2, 'simplified');
});

test('a track that does not close is joined end to end and says so', () => {
  const pts = [];
  for (let a = 0; a <= 1.5 * Math.PI; a += 0.02) pts.push(at(300 * Math.cos(a), 300 * Math.sin(a)));
  const loop = findLoop(pts);
  assert.equal(loop.closed, false);
  assert.equal(loop.start, 0);
  assert.equal(loop.end, pts.length - 1);
  assert.ok(loop.gap > 300 && loop.gap < 500);
  assert.ok(makePerimeter(pts, loop.start, loop.end).areaM2 > 0);
  assert.equal(findLoop([at(0, 0)]).closed, false);
});

test('area is right on the ellipsoid: a 0.01 x 0.01 degree box', () => {
  const box = [{ lat: 40, lon: -105 }, { lat: 40, lon: -104.99 }, { lat: 40.01, lon: -104.99 }, { lat: 40.01, lon: -105 }];
  const { areaM2 } = makePerimeter(box, 0, 3, 0);
  // Reference: GeographicLib's geodesic area on WGS84, 948,099.2 m2.
  assert.ok(Math.abs(areaM2 - 948099.2) < 50, `area ${areaM2}`);
});

test('reads DJI video subtitles (.SRT) in every layout', () => {
  const m3 = `1
00:00:00,000 --> 00:00:00,033
<font size="28">FrameCnt: 1, DiffTime: 33ms
2026-12-04 14:05:09.123
[iso: 100] [shutter: 1/1000.0] [fnum: 2.8] [ev: 0] [focal_len: 24.00] [latitude: 38.201234] [longitude: -84.501234] [rel_alt: 50.000 abs_alt: 300.123] [ct: 5500] </font>

2
00:00:00,033 --> 00:00:00,066
<font size="28">FrameCnt: 2, DiffTime: 33ms
2026-12-04 14:05:09.156
[latitude : 38.201300] [longtitude : -84.501300] [rel_alt: 50.000 abs_alt: 300.123]</font>

3
00:00:00,066 --> 00:00:00,100
HOME(-84.5000,38.2000) 2017.08.05 14:11:51
GPS(-84.501400,38.201400,15) BAROMETER:50.1

4
00:00:00,100 --> 00:00:00,133
[latitude: 0.000000] [longitude: 0.000000]
`;
  const p = parseSrt(m3.replace(/\n/g, '\r\n'));
  assert.equal(p.length, 3);
  assert.deepEqual([p[0].lat, p[0].lon], [38.201234, -84.501234]);
  assert.equal(p[0].t, new Date(2026, 11, 4, 14, 5, 9, 123).getTime());
  assert.deepEqual([p[1].lat, p[1].lon], [38.2013, -84.5013]);
  assert.deepEqual([p[2].lat, p[2].lon], [38.2014, -84.5014]);
});

test('reads CSV from Airdata, PhantomHelp and other tools', () => {
  const airdata = 'time(millisecond),datetime(utc),latitude,longitude,height_above_takeoff(feet)\n0,2026-12-04 19:05:00,38.2,-84.5,0\n100,2026-12-04 19:05:00.1,38.2001,-84.5001,3\n';
  const a = parseCsv(airdata);
  assert.equal(a.length, 2);
  assert.equal(a[0].t, Date.UTC(2026, 11, 4, 19, 5, 0));
  const ph = 'sep=,\n"CUSTOM.updateTime [local]","HOME.latitude","HOME.longitude","OSD.latitude","OSD.longitude"\n"1:00",38.1,-84.1,38.2,-84.5\n"1:01",38.1,-84.1,0,0\n"1:02",38.1,-84.1,38.2002,-84.5002\n';
  const b = parseCsv(ph);
  assert.deepEqual(b.map(x => x.lat), [38.2, 38.2002]);
  assert.deepEqual(parseCsv('Lat;Lon\n38,2;x\n38.5;-84.5\n').map(x => x.lon), [-84.5]);
  assert.throws(() => parseCsv('a,b\n1,2\n'), /latitude/);
});

test('reads KML and GPX tracks', () => {
  const line = '<kml><Document><Placemark><LineString><coordinates>-84.5,38.2,10 -84.501,38.201,10\n-84.502,38.202,10</coordinates></LineString></Placemark></Document></kml>';
  assert.equal(parseKmlTrack(line).length, 3);
  const gx = '<kml><gx:Track><when>2026-12-04T19:05:00Z</when><when>2026-12-04T19:05:01Z</when><gx:coord>-84.5 38.2 10</gx:coord><gx:coord>-84.501 38.201 10</gx:coord></gx:Track></kml>';
  const g = parseKmlTrack(gx);
  assert.deepEqual(g[1], { lat: 38.201, lon: -84.501, t: Date.UTC(2026, 11, 4, 19, 5, 1) });
  const poly = '<kml><Polygon><outerBoundaryIs><LinearRing><coordinates>-84.5,38.2 -84.4,38.2 -84.4,38.3 -84.5,38.2</coordinates></LinearRing></outerBoundaryIs></Polygon></kml>';
  assert.equal(parseKmlTrack(poly).length, 4);
  const gpx = '<gpx><trk><trkseg><trkpt lat="38.2" lon="-84.5"><time>2026-12-04T19:05:00Z</time></trkpt><trkpt lon="-84.501" lat="38.201"/></trkseg></trk></gpx>';
  const x = parseGpx(gpx);
  assert.equal(x.length, 2);
  assert.equal(x[0].t, Date.UTC(2026, 11, 4, 19, 5, 0));
  assert.equal(x[1].lon, -84.501);
  assert.equal(parseTrackText('a.GPX', gpx).length, 2);
  assert.throws(() => parseTrackText('a.doc', ''), /can't read/);
});

test('DJI log frames: positions in the air only', () => {
  const f = (lat, lon, h, gps = true) => ({ osd: { latitude: lat, longitude: lon, height: h, isGPSUsed: gps }, custom: { dateTime: '2026-12-04T19:05:00Z' } });
  const t = framesToTrack([f(0, 0, 0), f(38.2, -84.5, 0), f(38.2, -84.5, 5), f(38.21, -84.5, 30), f(38.25, -84.6, 30, false), f(38.2, -84.5, 1)]);
  assert.equal(t.length, 2);
  assert.equal(t[1].lat, 38.21);
  assert.equal(t[0].t, Date.UTC(2026, 11, 4, 19, 5, 0));
  assert.equal('h' in t[0], false);
});

test('photos and several clips join in time order', () => {
  const ph = photosToTrack([
    { name: 'DJI_0002.JPG', lat: 38.2, lon: -84.5, time: new Date(2000) },
    { name: 'DJI_0001.JPG', lat: 38.1, lon: -84.5, time: new Date(1000) },
    { name: 'DJI_0003.JPG', lat: null, lon: null, time: new Date(3000) },
  ]);
  assert.deepEqual(ph.map(p => p.lat), [38.1, 38.2]);
  assert.deepEqual(joinTracks([[{ lat: 2, lon: 2, t: 20 }], [], [{ lat: 1, lon: 1, t: 10 }]]).map(p => p.lat), [1, 2]);
  assert.deepEqual(joinTracks([[{ lat: 2, lon: 2 }], [{ lat: 1, lon: 1 }]]).map(p => p.lat), [2, 1]);
});

test('cleaning drops hovering and GPS jumps', () => {
  const t0 = 0;
  const pts = [at(0, 0), at(0, 0.2), at(0, 10), at(5000, 10), at(0, 20)].map((p, i) => ({ ...p, t: t0 + i * 1000 }));
  assert.equal(cleanTrack(pts).length, 3);
  assert.equal(simplify([at(0, 0), at(0, 50), at(0, 100)], 1).length, 2);
});

test('trims the trip out and back from a flight along one side of a fire', () => {
  // Launch at (0, -800), fly straight north 600 m, follow a wiggly fire edge east for 1 km, fly straight home.
  const pts = [];
  for (let y = -800; y <= -200; y += 5) pts.push(at(0, y));
  for (let x = 0; x <= 1000; x += 5) pts.push(at(x, -200 + 40 * Math.sin(x / 60)));
  const end = pts.at(-1);
  for (let k = 1; k <= 120; k++) pts.push({ lat: end.lat + (at(0, -800).lat - end.lat) * k / 120, lon: end.lon + (at(0, -800).lon - end.lon) * k / 120 });
  const t = trimLegs(pts);
  assert.equal(t.loop, false);
  const proj = makeProjection(C.lat, C.lon);
  const [sx, sy] = proj.toXY(pts[t.start].lat, pts[t.start].lon), [ex] = proj.toXY(pts[t.end].lat, pts[t.end].lon);
  assert.ok(Math.abs(sy + 200) < 60 && sx < 60, `edge starts at ${sx}, ${sy}`);
  assert.ok(ex > 940, `edge ends at x ${ex}`);
  // A loop flight keeps its loop.
  const loop = trimLegs(flight());
  assert.equal(loop.loop, true);
});

test('joins the sides from several flights into a perimeter, marking the gaps', () => {
  // Three sides of a 1 km square flown as separate flights, in a muddled order and direction.
  const side = (a, b) => { const out = []; for (let k = 0; k <= 50; k++) out.push(at(a[0] + (b[0] - a[0]) * k / 50, a[1] + (b[1] - a[1]) * k / 50)); return out; };
  const south = side([0, 0], [1000, 0]), east = side([1000, 1000], [1000, 50]), north = side([1000, 1000], [0, 1000]);
  const { ring, joins, order } = chainPieces([south, north, east]);
  assert.deepEqual(order.map(o => o.index), [0, 2, 1]);
  assert.deepEqual(order.map(o => o.reversed), [false, true, false]);
  assert.equal(joins.length, 2);
  assert.ok(Math.abs(joins[0].lengthM - 50) < 2, `gap ${joins[0].lengthM}`);
  assert.ok(Math.abs(joins[1].lengthM - 1000) < 5, 'the west side, not flown');
  const { areaM2, lengthM } = ringStats(ring);
  assert.ok(Math.abs(areaM2 - 1e6) / 1e6 < 0.01, `area ${areaM2}`);
  assert.ok(Math.abs(lengthM - 4000) < 20);
  assert.deepEqual(chainPieces([]), { ring: [], joins: [], order: [] });
  assert.ok(Math.abs(lineLength(south) - 1000) < 5);
  assert.ok(Math.abs(dist(at(0, 0), at(300, 400)) - 500) < 2);
});

test('fire KML: lines only, or a perimeter with the gaps marked', () => {
  const time = new Date(2026, 11, 4, 14, 5).getTime();
  const edges = [{ name: 'Fire edge: flight 1', points: [at(0, 0), at(500, 0)] }, { name: 'Fire edge: flight 2', points: [at(500, 500), at(0, 500)] }];
  const line = fireKml({ name: 'Smith <Fire>', time, edges });
  assert.ok(line.includes('<name>Smith &lt;Fire&gt; fire line 2026-12-04 14:05</name>'));
  assert.equal((line.match(/<LineString>/g) || []).length, 2);
  assert.ok(!line.includes('<Polygon>'));
  assert.ok(line.includes('Fire line flown: 0.62 mi'));
  const { ring, joins } = chainPieces(edges.map(e => e.points));
  const st = ringStats(ring);
  const per = fireKml({ name: 'Smith Fire', time, edges, ring, joins, ...st, tracks: [{ name: 'Flight 1 (whole flight)', points: [at(0, -100), at(0, 0)] }] });
  assert.ok(per.includes('<name>Smith Fire perimeter 2026-12-04 14:05</name>'));
  assert.ok(per.includes(`<Data name="acres"><value>${(st.areaM2 / ACRE_M2).toFixed(2)}</value></Data>`));
  assert.ok(per.includes('Gap 1 (not flown)') && per.includes('Gap 2 (not flown)'));
  assert.ok(per.includes('so the area is approximate'));
  assert.ok(per.includes('<Folder><name>Flight tracks</name>'));
  const r = per.match(/<LinearRing><coordinates>([^<]*)</)[1].split(' ');
  assert.equal(r[0], r.at(-1), 'ring is closed');
  assert.equal(perimeterFileName('Smith Fire', time), 'Smith-Fire-perimeter-2026-12-04-1405.kml');
  assert.equal(perimeterFileName('  ', null, 'fire-line'), 'fire-fire-line.kml');
});

test('single loop flight: perimeter matches the circle', () => {
  const pts = flight();
  const loop = findLoop(pts);
  const per = makePerimeter(pts, loop.start, loop.end);
  const kml = fireKml({ name: 'X', edges: [{ name: 'e', points: per.ring }], ring: per.ring, areaM2: per.areaM2, lengthM: per.lengthM });
  assert.ok(!kml.includes('not flown'));
  assert.ok(kml.includes(`${(per.areaM2 / ACRE_M2).toFixed(1)} acres`));
});
