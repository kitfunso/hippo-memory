// The lit house of the home page, a file of its own so its 50 KB never holds up the first screen. FunctionHouse.astro shows it.
import type { APIRoute } from 'astro';
import { svg } from '../lib/function-house/file';

export const GET: APIRoute = () => new Response(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
