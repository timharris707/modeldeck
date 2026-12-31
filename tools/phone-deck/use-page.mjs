#!/usr/bin/env node
// Makes this computer's deck show another computer's usage page, or stop.
// ModelDeck checks the page address itself. ModelDeck must be the one on this
// computer, because the change carries its token.
const usage = `Usage: node tools/phone-deck/use-page.mjs <page address>
       node tools/phone-deck/use-page.mjs off`;

async function usePage(args, daemonUrl) {
  const [page] = args;
  if (args.length !== 1 || !page || page.startsWith('-')) throw new Error(usage);
  const daemon = URL.parse(daemonUrl);
  if (daemon?.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(daemon.hostname)
    || daemon.username || daemon.password) {
    throw new Error('DAEMON_URL must be http://127.0.0.1:<port>. Nothing changed.');
  }
  const silent = `ModelDeck does not answer at ${daemon.origin}.`;
  const ask = async (route, options) => {
    const response = await fetch(new URL(route, daemon), { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) })
      .catch(() => null);
    const answer = await response?.json().catch(() => null);
    if (!response?.ok && answer?.error) throw new Error(`${answer.error}. Nothing changed.`);
    if (!response?.ok || !answer) throw new Error(silent);
    return answer;
  };
  const { token } = await ask('/api/session');
  if (typeof token !== 'string') throw new Error(silent);
  const settings = await ask('/api/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-ModelDeck-Token': token,
      Cookie: `modeldeck_session=${encodeURIComponent(token)}`,
    },
    body: JSON.stringify(page === 'off'
      ? { proxyRole: 'host', poolHubUrl: '' }
      : { proxyRole: 'remote', poolHubUrl: page }),
  });
  return settings.poolHubUrl
    ? `The deck on this computer now shows the usage page at ${settings.poolHubUrl}.`
    : `The deck on this computer no longer shows a usage page.
This removes no forwarder. If this computer had one, see docs/after-the-proxy.md.`;
}

try {
  console.log(await usePage(process.argv.slice(2), process.env.DAEMON_URL || 'http://127.0.0.1:3867'));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
