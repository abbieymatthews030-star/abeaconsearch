function panel(title, { hours, history }) {
  const current = history[0];
  const stale = current && Date.now() - current.at > (hours * 60 + 10) * 60000;
  const rows = history
    .map(
      (item) =>
        '<tr><td>' +
        new Date(item.at).toISOString().slice(5, 16).replace('T', ' ') +
        '</td><td>' +
        item.test +
        '</td><td>' +
        item.status +
        '</td><td>' +
        (item.ms / 1000).toFixed(2) +
        's</td></tr>',
    )
    .join('');
  const status = stale ? 'Overdue' : (current?.status ?? 'Starting');
  const ok = ['healthy', 'matched'].includes(status);
  return (
    '<section><small>' +
    title +
    ' · Every ' +
    hours +
    (hours === 1 ? ' hour' : ' hours') +
    '</small><h2 class="' +
    (ok ? 'ok' : 'warn') +
    '">' +
    status +
    '</h2>' +
    (rows
      ? '<table><thead><tr><th>UTC</th><th>Check</th><th>Result</th><th>Time</th></tr></thead><tbody>' +
        rows +
        '</tbody></table>'
      : 'Refresh in one minute for the first check.') +
    '</section>'
  );
}
export function dashboard(data) {
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>ABeaconSearch · Service status</title><style>body{background:#101920;color:#ecf5f7;font:16px/1.55 system-ui;margin:5vh auto;padding:0 4%;max-width:820px}a,.ok{color:#72e5c2}.warn{color:#ffd188}section{background:#192832;border:1px solid #344754;border-radius:16px;padding:4%;margin:24px 0}small,th,p{color:#b1c6d3}h1{font-size:clamp(30px,6vw,54px);letter-spacing:-.045em;margin:16px 0}h2{text-transform:capitalize;margin:6px 0 18px}table{font-size:clamp(11px,2vw,15px);width:100%;text-align:left;border-collapse:collapse}td,th{border-top:1px solid #344754;padding:10px 4px}td:last-child,th:last-child{text-align:right}</style><main><a href="https://abeaconsearch.com">ABeaconSearch</a><h1>Service status</h1><p>Automated checks from Cloudflare. Each panel shows up to 24 recent checks.</p>' +
    panel('API availability', data.availability) +
    panel('Search quality', data.search) +
    '<p>The search check looks for a known source among the first five results. It alternates between two public questions. Other sources may also be useful. No visitor searches are recorded by these agents.</p><a href="/status.json">View JSON</a></main></html>'
  );
}
