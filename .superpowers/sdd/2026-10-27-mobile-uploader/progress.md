# SDD ledger — plan: docs/superpowers/plans/2026-10-27-mobile-uploader.md

## Rulings
- worktree: stay on main (project norm direct-to-main; user consented via plan approval + prior main commits; cost if wrong: low, reversible doc+tooling commits).
- TDD adaptation: no test framework in this static-site project; bridge uses test-bridge.js (node built-in http+assert); PWA uses curl+behavioral; skill uses grep+behavioral.
- bash scripts (sdd-workspace/task-start/task-done/review-package) unavailable on Windows/pwsh → manual equivalents (write ledger, read briefs from plan file, run verifications via pwsh/node, append completion lines).

## Pre-flight (interface scan)
- T2 consumes T1 bridge GET / (serves app/index.html) — consistent (T1 serves if exists, T2 creates the files).
- T3 consumes T1 _inbox.json shape {id,file,origName,ts,status} — consistent.
- T4 consumes T1+T2+T3 — consistent.
- T5 (probe) — no dependency.
Pre-flight: clean, no conflicts.

## Progress
Task 1: complete (commits e800a52..54829de, tests: node test-bridge.js → "bridge OK" exit 0; 5 assertions: 401 bad token / 200+file+inbox+pending / status pending=1 / 401 missing token / 413 oversize). Ruling: oversize drain — removed req.destroy() (killed client socket → -1); send 413 + drain/discard rest, no destroy. Ruling: config at 待上传/_bridge_config.json (outside repo, spec §5.2); pwsh console DISPLAYS UTF-8 Chinese as mojibake but file content correct (verified via read tool) — trust read tool over Get-Content display.
Task 2: complete (commits 54829de..33b0509, tests: test-bridge re-run OK exit0; GET / 200 (1456B serves index.html); GET /app.js 200 text/javascript; GET /manifest.json 200; bridge __main reads _bridge_config.json + listens 8390). Ruling: config at tools/mobile-uploader/_bridge_config.json (next-to-script, gitignored) per plan — __main reads path.join(__dirname,'_bridge_config.json'); spec §5.2 said 待上传/ but next-to-script cleaner for path resolution; uploadRoot inside still points to 待上传/. Ruling: regex `<input type=file` didn't match `<input type="file"` (quoted) — input IS present; assertion too literal, not a real gap.
Task 3: complete (commits 33b0509..<new>, tests: grep 4/4 keywords (处理待上传/_inbox.json/pending/processed) docs==live True; behavioral — test image→compress_image.py exit0 (noop guard)→placed content/daily/工作日记/test-inbox-001.jpg 106KB + .txt + inbox[0].status=processed; artifacts cleaned). live SKILL.md mirrored (edit succeeded, grep confirmed).
Task 4: complete (commits 5697102..<new>, tests: bridge binds 0.0.0.0:8390 (uploadRoot=待上传); curl POST /upload (sim phone, real image base64) → 200 {ok,id}; file written 待上传/<id>_lan-test-001.jpg; _inbox.json 1 entry status=pending; GET /status pending=1; cleaned). 启动桥接.bat launches DSH node.exe bridge.js. Ruling: phone real-test = user-verifies (bridge binds 0.0.0.0 LAN-reachable; curl proved HTTP path; skill path proved Task 3).
Task 5: complete (probe, no commit). Finding: Tailscale NOT installed; login.tailscale.com:443 unreachable (Test-NetConnection hung >30s → GFW block, TcpTestSucceeded=False, IP 192.200.0.109). → Tailscale control plane not accessible from China → Tailscale NOT feasible. Defer tunnel sub-task. LAN path (primary) works (bridge 0.0.0.0:8390). For '随时随地' access: 自建中继 = future separate project (per spec 后续).

## Final review (subagent 8618a47f, fresh-context) + re-grade
Findings (re-graded by effect):
- #1 Critical: unauth crash — GET / route (bridge.js:85) has NO auth + decodeURIComponent not in try/catch → `GET /%ZZ` throws URIError → Node exits (no uncaughtException). Anyone on LAN/tunnel. FIX.
- #2 Important: same-ms same-name collision — tsId() ms-res + fname=id_sn → 2 same-origName same-ms → 2nd writeFileSync overwrites 1st, both inbox entries point to 1 file. PWA fires concurrent (multi-file). FIX (random suffix on id).
- #3 Important: path-containment startsWith(appDir) no separator → sibling 'app*' served; _bridge_config.json (token) safe by luck (_prefix). FIX (separator).
- #4 Important: corrupt/missing _inbox.json — readInbox catch→[] (corrupt==empty, no error reported, deviates plan /status error field); next upload overwrites corrupt (destroys recovery). FIX (distinguish corrupt vs empty; /status error; back up corrupt before fresh).
- #5 re-grade Minor: behavior CORRECT (sync I/O serializes RMW → no lost entries); gap = no test + undocumented invariant. Include concurrency test (verifies #2) + load-bearing comment.
- #9 re-grade Important: 401/405 don't drain body → unauth large body to /upload bypasses 12MB cap (cap checked post-auth) → memory DoS, esp. tunnel. FIX (req.resume on 401/405).
- #10 Minor→fold into #1: GET /?query → 404 (=== / before query strip). FIX (strip ? before check).
Deferred minors: #6 timing-safe compare / #7 CORS * / #8 bind 0.0.0.0 / #11 TOCTOU statSync / #12 non-atomic inbox write / #13 status-term drift (docs say ok/fail, impl+skill use processed/failed — impl consistent, docs stale).
Correct (verified, no change): safeName (no traversal), base64 decode, token fail-closed, 413/drain, 401 no-write (implicit), GET / serves app.
Fix pass: #1 #2 #3 #4 #9 #10 (+ #5 test/comment). Each TDD.
Final fix pass (commit <new>, GREEN 13/13):
- #1 Critical fixed: decodeURIComponent try/catch → 400 on GET /%ZZ (was uncaught URIError crash, no auth on GET /). tests: /%ZZ + /%E2%82 → 400.
- #2 Important fixed: id = tsId() + "_" + crypto.randomBytes(3).hex → no same-ms same-name collision. test: 5 parallel same-name → 5 distinct files + 5 inbox.
- #3 Important fixed: containment = fp===appDir || fp.startsWith(appDir+path.sep). test: sibling app-test/leak.txt → 404 (was served via prefix match).
- #4 Important fixed: readInbox {ok,arr}|{ok:false,error}; GET /status surfaces error on corrupt; corrupt inbox backed up to _inbox.json.corrupt-<ts> before fresh. test: corrupt → /status error + upload backs up + fresh inbox 1.
- #9 Important fixed: deny() helper drains body (req.resume) on 401/405/400/bad-uri → no unauth memory DoS via large body. test: bad token + 2MB body → 401 clean (not -1).
- #10 fixed: strip ? before === / check → GET /?query → index.html. test.
- #5 Minor addressed: concurrency test (5 parallel) + load-bearing comment on sync-I/O RMW (do not make async without lock).
Deferred minors (not fixed): #6 timing-safe token compare / #7 CORS * / #8 bind 0.0.0.0 / #11 TOCTOU statSync (mitigated: statSync now in try/catch) / #12 non-atomic inbox write / #13 status-term drift (docs stale ok/fail vs impl processed/failed — impl+skill consistent).
