// A phone may break a line between the two hyphens of a flag, so every flag in code is wrapped to stay whole.
const keepFlags = (code) => code.replace(/(?<![\w-])--[a-z][\w-]*(?![^<>]*>)/g, '<span class="nw">$&</span>');

export async function onRequest(_context, next) {
  const res = await next();
  if (!res.headers.get('content-type')?.includes('text/html')) return res;
  return new Response((await res.text()).replace(/<code\b[\s\S]*?<\/code>/g, keepFlags), res);
}
