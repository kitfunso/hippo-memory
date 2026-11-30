export const PILOT_AREAS = ['src/store/', 'src/entry/'];
export const GLOBAL_SOURCES = ['schema', 'trigger'];

export const inScope = ({ source, where }) =>
  GLOBAL_SOURCES.includes(source) || PILOT_AREAS.some((area) => where.startsWith(area));
