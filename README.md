# Job Agent

Upload your CV, find **UK and remote jobs** that fit it, and get a **tailored CV and cover letter in seconds**. Anyone can use it: no account, and the server never stores a CV.

| Step | What happens |
|---|---|
| **1. Add your CV** | Drop a PDF, Word (.docx) or text file, or paste the text. Claude reads it once and builds a profile: skills, experience, years, and suggested roles to search. The profile is kept in **your browser only**. |
| **2. Search** | Type a role, pick a place (UK, a city, or Remote) and whether to include remote jobs. About ten sources are searched at once and results appear as each one answers, usually in 1 to 3 seconds. |
| **3. Match score** | Every job gets a High / Medium / Low match from your skills, title, seniority and the experience asked for. It is worked out **in your browser**, so your CV is not sent with searches. |
| **4. Tailor** | One click writes a tailored CV and cover letter, streamed live. It only uses facts from your CV and never invents experience. Print or save as PDF from the browser, or copy the text. |

It does not press "Apply" for you. You review the CV and letter and apply on the company's own page.

## Run it

1. Install Node.js 18 or newer.
2. Copy `.env.example` to `.env` and add your keys (see below).
3. Double-click `start.bat`, or run `npm start`, then open http://localhost:5178.

No `npm install` is needed: there are no dependencies.

### Keys

| Key | Needed for | Cost |
|---|---|---|
| `ANTHROPIC_API_KEY` | Reading CVs and tailoring (console.anthropic.com) | Pay as you go |
| `ADZUNA_APP_ID` + `ADZUNA_APP_KEY` | UK job boards (developer.adzuna.com) | Free |
| `REED_API_KEY` | More UK jobs (reed.co.uk/developers) | Free |

Remote jobs (Remotive, RemoteOK) and company career boards (Greenhouse, Lever, Ashby) need no key. Without the Anthropic key, search still works and upload and tailoring switch off.

## Put it online for anyone

The repo includes a `Dockerfile` and `render.yaml`. On render.com choose **New, then Blueprint**, pick the repo, and paste your keys when asked. The app then runs for anyone with the link.

Because every upload and tailor is a paid AI call, public use is limited. Defaults: 8 CV uploads, 40 tailors and 150 searches per visitor per hour, and 2,000 AI calls per day for the whole site. Change them with `LIMIT_*` and `AI_DAILY_LIMIT` in `.env`, and set the daily limit to a number you are happy to pay for.

## Why it is fast

- **Parallel sources.** All sources are called at once and each result list is shown the moment it arrives, so you never wait for the slowest one.
- **Cached feeds.** Remote feeds are cached for 3 hours and company boards for 30 minutes, so a repeat search takes tens of milliseconds.
- **Scoring in the browser.** Matching needs no server round trip.
- **Streaming tailoring.** The CV and cover letter are written in parallel and the first words show in about a second. Claude Haiku is the default model; set `TAILOR_MODEL=claude-sonnet-5-5` for better writing at lower speed.
- **Prompt caching.** Your profile goes first in each request and is marked for caching, so tailoring many jobs with one CV re-reads it cheaply.
- **Full advert only when needed.** If a listing has a short snippet, the full text is fetched from the board before writing.

## Privacy

- The CV profile is stored in your browser's `localStorage`. **Remove** on the CV card deletes it.
- The server stores nothing: no accounts, no uploads, no logs of CV content. It only keeps short-lived in-memory rate-limit counters.
- Your CV text goes to Anthropic's API when it is read and when a job is tailored. Job searches send only the role, place and date filter.

## Job sources

Adzuna and Reed (UK), Remotive and [RemoteOK](https://remoteok.com) (remote, with credit), and the public career boards of the companies listed in `lib/boards.json` (Greenhouse, Lever, Ashby). To add a company, add its board name there. Match scores are estimates, not a prediction of being hired.

## Tests

```bash
npm test
```

32 automated tests with fake job sources and a fake Claude (no network, no key): scoring, location and remote rules, caching, DOCX reading, upload limits, streaming, prompt safety, the full HTTP API and the rate limits.

## Files

- `server.js`: web server, rate limits, API
- `lib/sources.js`: Adzuna, Reed, Remotive, RemoteOK and company boards, run in parallel
- `lib/boards.json`: company boards to search
- `lib/cv.js`: CV upload (PDF, DOCX, text) to a profile
- `lib/claude.js`: small Claude API client (structured answer and streaming)
- `lib/tailor.js`: the CV and cover letter prompts
- `public/match.js`: match scoring, shared by browser and tests
- `public/`: the app (HTML, CSS, JS, PWA manifest, service worker, icons)
