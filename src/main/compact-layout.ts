/** All coordinates are Electron DIP, including displays with negative origins. */
export interface Bounds { x: number; y: number; width: number; height: number }
export type DockEdge = 'left' | 'right' | 'top' | 'bottom';
export const DEFAULT_SIZE = { width: 190, height: 220 };
export function fit(bounds: Bounds, area: Bounds): Bounds {
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
  return { width: Math.round(width), height: Math.round(height), x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))), y: Math.round( Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))) };
}
export function resizeCorner(bounds: Bounds, corner: string, dx: number, dy: number, area: Bounds): Bounds {
  const west = corner.includes('w'), north = corner.includes('n');
  const change = Math.abs(dx) > Math.abs(dy * 190 / 220) ? (west ? -dx : dx) : (north ? -dy : dy) * 190 / 220;
  const width = Math.max(Math.min(120, area.width), Math.min(420, area.width, area.height * 190 / 220, bounds.width + change));
  const height = Math.round(width * 220 / 190);
  return fit({ x: west ? bounds.x + bounds.width - width : bounds.x, y: north ? bounds.y + bounds.height - height : bounds.y, width: Math.round(width), height }, area);
}
export function dockEdge(bounds: Bounds, area: Bounds): DockEdge | undefined {
  const distances: [DockEdge, number][] = [['left', Math.max(0, bounds.x - area.x)], ['right', Math.max(0, area.x + area.width - bounds.x - bounds.width)], ['top', Math.max(0, bounds.y - area.y)], ['bottom', Math.max(0, area.y + area.height - bounds.y - bounds.height)]];
  distances.sort((a, b) => a[1] - b[1]);
  return distances[0][1] <= 20 ? distances[0][0] : undefined;
}
export function dockBounds(bounds: Bounds, area: Bounds, edge: DockEdge): Bounds {
  const vertical = edge === 'left' || edge === 'right';
  const width = vertical ? 24 : 48, height = vertical ? 48 : 24;
  return fit({ x: edge === 'left' ? area.x : edge === 'right' ? area.x + area.width - width : bounds.x + (bounds.width - width) / 2, y: edge === 'top' ? area.y : edge === 'bottom' ? area.y + area.height - height : bounds.y + (bounds.height - height) / 2, width, height }, area);
}
