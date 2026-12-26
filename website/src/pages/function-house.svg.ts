// The lit house of the home page, a file of its own so its 50 KB never holds up the first screen. FunctionHouse.astro shows it.
import type { APIRoute } from 'astro';
import { functionGroups } from '../content/functions';
import { drawHouse } from '../lib/function-house/draw.mjs';

export const GET: APIRoute = () => new Response(drawHouse(functionGroups), { headers: { 'Content-Type': 'image/svg+xml' } });
