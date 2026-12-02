export function projectOfName(file) {
  const m = /\.(process|server|slow)\.test\.(ts|mjs)$/.exec(file);
  return m ? m[1] : 'unit';
}
