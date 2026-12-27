export type Point = { lat: number; lng: number };
const rad = Math.PI / 180;

export function distanceM(a: Point, b: Point): number {
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function offset(p: Point, meters: number, bearing: number): Point {
  const lat = p.lat + (meters * Math.cos(bearing)) / 111_320;
  const lng = p.lng + (meters * Math.sin(bearing)) / (111_320 * Math.max(0.01, Math.cos(p.lat * rad)));
  return { lat: Math.max(-90, Math.min(90, lat)), lng: ((lng + 540) % 360) - 180 };
}
