import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  stages: [
    { duration: '15s', target: 50 },
    { duration: '45s', target: 250 },
    { duration: '15s', target: 0 }
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<250']
  }
};

const BASE_URL = __ENV.TARGET_URL || 'http://localhost';

export default function () {
  const idx = 1 + ((__VU * 1000 + __ITER) % 1000);
  const rollNo = `SSRB26${String(idx).padStart(6, '0')}`;
  const res = http.post(
    `${BASE_URL}/api/public/results/lookup`,
    JSON.stringify({ rollNo, dob: '1998-06-15' }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  check(res, {
    'status is 200 or 404 (not 5xx)': (r) => r.status === 200 || r.status === 404
  });
  sleep(0.1);
}
