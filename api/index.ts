// The whole app as one Vercel function. vercel.json sends every path that is not a file here,
// and the app sees the original path (/health, /docs, /api/orders, ...).
export { default } from '../src/index.js';
