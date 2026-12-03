import http from 'node:http';
import 'dotenv/config';

const port = Number(process.env.PATIENT_PORT || 5173);
const origin = 'http://127.0.0.1:' + Number(process.env.PORT || 3000);
http.createServer((_request, response) => {
  response.writeHead(302, { Location: origin + '/' });
  response.end();
}).listen(port, '127.0.0.1', () => console.log(`MediQueue: http://localhost:${port}`));
