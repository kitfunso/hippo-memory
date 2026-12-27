// The drawing as a file, made once in a build. Its address holds a hash of its content, so an old copy never meets a new script.
import { createHash } from 'node:crypto';
import { functionGroups } from '../../content/functions';
import { drawHouse } from './draw.mjs';

export const svg = drawHouse(functionGroups);
export const address = `/function-house.svg?v=${createHash('sha256').update(svg).digest('hex').slice(0, 8)}`;
