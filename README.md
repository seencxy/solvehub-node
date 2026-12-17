# solvehub-node

Node client for the [SolveHub](https://www.tiam.codes) CAPTCHA API — **one REST endpoint** for
Cloudflare Turnstile, Cloudflare Interstitial, DataDome, Akamai, PerimeterX / HUMAN, Imperva,
AWS WAF, Alibaba Cloud CAPTCHA 2.0, Arkose FunCaptcha, hCaptcha, reCAPTCHA v2/v3 (and Enterprise),
GeeTest v4 and more — see the [live price list](https://www.tiam.codes/docs/prices).

- **Zero dependencies.** Node 18+ only, for the built-in `fetch`.
- **Pay per solved task.** The price is frozen at creation and charged only when the task
  completes; failed or cancelled tasks are refunded.
- **Idempotent.** Every create request carries an `Idempotency-Key`, so a network timeout never
  turns into a duplicate charge.
- **Proxy aware.** Pass `{ proxy: 'http://user:pass@host:port' }`; the client converts it into the fields each
  type expects. Cookie-based challenges return cookies you reuse **with the same IP and User-Agent**.

## Install

```bash
npm install "github:seencxy/solvehub-node"
```

Or copy `index.js` into your project — it is a single ESM file.

## Quick start

```js
import { SolveHub } from 'solvehub';

const client = new SolveHub(process.env.SOLVEHUB_KEY);

const task = await client.solve('turnstile', {
  websiteURL: 'https://example.com/login',
  websiteKey: '0x4AAAAAAA_SITE_KEY',
});

console.log(task.solution.value); // the token you post back to the site
```

`solve()` creates the task, polls every 2–3 s with backoff and resolves once the task is `completed`.
Use `createTask()` + `wait()` when you want to drive polling yourself.

## Cookie-based challenges

```js
const task = await client.solve(
  'datadome',
  { websiteURL: 'https://example.com', captchaUrl: 'https://example.com/captcha' },
  { proxy: 'http://user:pass@host:port' },
);

const cookies = task.solution.cookies;   // { datadome: '...' }
const userAgent = task.solution.userAgent;

// reuse BOTH, from the same IP, in your test session
```

## Webhooks instead of polling

```js
const config = await client.setWebhook('https://your-app.example/solvehub'); // signing secret returned once
```

Deliveries are signed with **HMAC-SHA256** over `timestamp + "." + rawBody`:

```js
import { verifyWebhook } from 'solvehub';

app.post('/solvehub', express.raw({ type: '*/*' }), (req, res) => {
  if (!verifyWebhook(req.body, req.get('x-solvehub-signature'), process.env.WH_SECRET, req.get('x-solvehub-timestamp'))) {
    return res.sendStatus(401);
  }
  const { taskId, status } = JSON.parse(req.body.toString('utf8'));
  // the event is a notification: read the result with client.getTask(taskId)
  // ...
  res.sendStatus(204);
});
```

`verifyWebhook()` needs the **raw bytes** — do not re-serialise the JSON first.

## Concurrency

Every call is a plain `fetch`, so `Promise.all` with a small concurrency limit is enough:

```js
import pLimit from 'p-limit';
const limit = pLimit(8);
const results = await Promise.all(
  urls.map((url) =>
    limit(() => client.solve('turnstile', { websiteURL: url, websiteKey: SITE_KEY })),
  ),
);
```

## API surface

| Method | Endpoint | Notes |
| --- | --- | --- |
| `prices()` | `GET /v1/prices` | public price catalogue, no login needed |
| `createTask(type, task, { proxy })` | `POST /v1/tasks` | resolves with `queued` |
| `getTask(id)` | `GET /v1/tasks/{id}` | status + solution |
| `listTasks({ limit })` | `GET /v1/tasks` | most recent tasks |
| `cancelTask(id)` | `POST /v1/tasks/{id}/cancel` | queued tasks only; refunds the reserved amount |
| `balance()` | `GET /v1/balance` | available and reserved balance |
| `setWebhook(url)` | `PUT /v1/webhook` | HTTPS callback; returns the signing secret once |

`solve()` and `wait()` are conveniences on top of the above. A task that stays `uncertain`
(result or cost still being confirmed) is **not** terminal: polling continues — never create a replacement task.

## Links

- Website and docs: <https://www.tiam.codes>
- API reference: <https://www.tiam.codes/docs>
- Python client: [solvehub-python](https://github.com/seencxy/solvehub-python)
- Cookie glossary: <https://seencxy.github.io/glossary/> — what `_abck`, `reese84`, `_px3` and `cf_clearance` each contain, and why they expire (English, 日本語, Bahasa Indonesia)

## Types

`types/index.d.ts` ships with the package; `SolveHub` accepts `{ baseUrl, timeout }` options.

## Licence

MIT — see [LICENSE](LICENSE).
