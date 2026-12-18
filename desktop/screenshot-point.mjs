export function screenshotPoint({ frame, screenshot }) {
  const shot = screenshot.frame;
  if (!shot || ![shot.x, shot.y, shot.w, shot.h].every(Number.isFinite) || shot.w <= 0 || shot.h <= 0)
    throw new Error("Observation has no valid screenshot frame; screenshot coordinates cannot be verified.");
  const left = shot.x - frame.x;
  const top = shot.y - frame.y;
  return ({ width, height }) => {
    const scaleX = shot.w / width;
    const scaleY = height === undefined ? scaleX : shot.h / height;
    return (x, y) => ({ x: left + x * scaleX, y: top + y * scaleY });
  };
}
