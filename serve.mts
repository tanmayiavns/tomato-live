import http from 'node:http';
import handler from './src/index.js';
http.createServer(handler).listen(3400);
