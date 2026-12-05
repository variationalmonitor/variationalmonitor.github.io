// Exercise the same fixed login path as a browser, keeping the operator key out of the request URL.
import worker from '../relay/worker.js';
export const privateOrigin = 'https://varmonitor.xyz';
export const privateState = privateOrigin + '/live/rehearsal/state.json';
export async function signIn(env, key) {
  return worker.fetch(new Request(privateOrigin + '/live/rehearsal/session', {
    method: 'POST', headers: { Origin: privateOrigin }, body: new URLSearchParams({ key }),
  }), env, { waitUntil() {} });
}
export function cookieOf(response) { return response.headers.get('Set-Cookie')?.split(';')[0] || ''; }
