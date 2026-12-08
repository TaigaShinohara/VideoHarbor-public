// First-run disclosure and consent for the data the workspace handles on this device.
// Nothing reads the source page until the person agrees. Only the version is stored.
export const CONSENT_VERSION = 1;
export const CONSENT_KEY = 'dataConsent';

async function load(env) {
  try {
    const area = env.chrome?.storage?.local;
    if (area) return (await area.get(CONSENT_KEY))?.[CONSENT_KEY];
    return Number(env.localStorage?.getItem(CONSENT_KEY));
  } catch { return null; }
}

async function persist(env) {
  const area = env.chrome?.storage?.local;
  if (area) await area.set({[CONSENT_KEY]: CONSENT_VERSION});
  else env.localStorage?.setItem(CONSENT_KEY, String(CONSENT_VERSION));
}

export async function ensureConsent({dialog, heading, accept, decline, background, env = globalThis}) {
  if (await load(env) === CONSENT_VERSION) return;
  dialog.hidden = false;
  background.inert = true;
  heading.focus({preventScroll: true});
  decline.addEventListener('click', () => env.close());
  await new Promise(resolve => accept.addEventListener('click', resolve, {once: true}));
  // A failed write only means the question is asked again next time.
  try { await persist(env); } catch {}
  dialog.hidden = true;
  background.inert = false;
}
