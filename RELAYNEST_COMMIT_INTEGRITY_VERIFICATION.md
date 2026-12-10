# RelayNest Phase 2 — Commit Integrity & Tree Equivalence Verification

**Target Audited Commit:** `78ca1cf73763b7f066600244d1305b9653b5a3bd`  
**Prior Staging-Verified Commit:** `4cae97653145dbb3cd0aefff3f2aa5220599740a`  
**Verification Date:** 2026-12-10  
**Conclusion:** **EQUIVALENT (0 bytes differ across all 113 files in `backend/` and `.github/`, plus `docs/` and `.gitignore`)**

---

## 1. Explanation of Parentless Root Commits

Prior to this audit, the temporary automated GitHub export helper copied workspace files into a staging directory using `git init && git push --force`. As a result, `4cae97653145dbb3cd0aefff3f2aa5220599740a` and `78ca1cf73763b7f066600244d1305b9653b5a3bd` were both created as root commits (`parents: []`) even though only documentation/report `.md` files changed between them.

Starting with the final evidence commit on top of `78ca1cf73763b7f066600244d1305b9653b5a3bd`, commits are created via normal `git clone` incremental commits on `main` (preserving parent history with `78ca1cf73763b7f066600244d1305b9653b5a3bd` as direct parent).

---

## 2. Cryptographic Git Tree OID & Archive Diff Proof

Comparing GitHub Git Trees API responses (`https://api.github.com/repos/HAVENORA1/RelayNest/git/trees/<sha>`) and downloading both full repository tarballs (`https://github.com/HAVENORA1/RelayNest/archive/<sha>.tar.gz`):

| Subtree / Blob Path | `4cae97653145dbb3cd0aefff3f2aa5220599740a` OID | `78ca1cf73763b7f066600244d1305b9653b5a3bd` OID | Match |
|---|---|---|---|
| `backend` (all source, migrations, tests, `package.json`, `pnpm-lock.yaml`, `wrangler.toml`, configs) | `e323d7a4998cd6ce9aab633dbe720a0d23768c29` | `e323d7a4998cd6ce9aab633dbe720a0d23768c29` | **IDENTICAL** |
| `.github` (`backend-ci.yml`, `staging-verify.yml`) | `2bde4fb6e9604e72b63a54f29349369a123335b4` | `2bde4fb6e9604e72b63a54f29349369a123335b4` | **IDENTICAL** |
| `docs` (`00-master-spec.md`–`10-roadmap.md`) | `c7de5a27d349145b798868bbb7b52e1921f07d20` | `c7de5a27d349145b798868bbb7b52e1921f07d20` | **IDENTICAL** |
| `.gitignore` | `b85c515f37a4d564a5932304797673ae1a643859` | `b85c515f37a4d564a5932304797673ae1a643859` | **IDENTICAL** |

Full archive `diff -ruN` between `4cae97653145dbb3cd0aefff3f2aa5220599740a` and `78ca1cf73763b7f066600244d1305b9653b5a3bd` reported differences **ONLY** in three root Markdown files:
1. `PROGRESS.md`
2. `RELAYNEST_CLOUDFLARE_STAGING_VERIFICATION_REPORT.md` (new report)
3. `RELAYNEST_PHASE_2_FINAL_VERIFICATION_REPORT.md`

Because **zero bytes** changed in any executable source, dependency, lockfile, migration, test, Wrangler config, or CI workflow, re-running live Cloudflare staging against a separate token is unnecessary per rule 4; furthermore, Linux CI (`backend-ci.yml`) **directly executed on commit `78ca1cf73763b7f066600244d1305b9653b5a3bd` itself** and passed every step!

---

## 3. GitHub Actions Runs Bound to Exact Commits

| Commit SHA | Workflow | Run URL | Observed Outcome |
|---|---|---|---|
| `4cae97653145dbb3cd0aefff3f2aa5220599740a` | `RelayNest Cloudflare Staging Verification` | https://github.com/HAVENORA1/RelayNest/actions/runs/48476748448 | **PASS** (D1 `0001`–`0003`, `UPDATE RETURNING`, FK, `db.batch()` commit + rollback, KV write/read/delete, `RATE_LIMITER` allow/`429`/13s recovery) |
| `4cae97653145dbb3cd0aefff3f2aa5220599740a` | `RelayNest Backend CI` | https://github.com/HAVENORA1/RelayNest/actions/runs/48476749313 | **PASS** (`typecheck`, `8/8` Node `36/36`, `1/1` workerd `3/3`, `wrangler deploy --dry-run`) |
| `78ca1cf73763b7f066600244d1305b9653b5a3bd` | `RelayNest Backend CI` | https://github.com/HAVENORA1/RelayNest/actions/runs/48477236600 | **PASS** (`typecheck`, `8/8` Node `36/36` in `2.74s`, `1/1` workerd `3/3` in `1.66s`, `wrangler deploy --dry-run` `510.48 KiB`) |

---

## 4. Machine-Verifiable SHA-256 Manifest (113 Files in `backend/` & `.github/`)

Save this block as `manifest.sha256` inside a checkout of `4cae976`, `78ca1cf`, or the child documentation commit on `main`, and run `sha256sum -c manifest.sha256`:

```text
c3abe7345908e9cde3139d1fbc0cfcc5f0212ebfdbcac08f37a8879b868ccb9f  .github/workflows/backend-ci.yml
31fdaf542e1bd717f11d5419ac622400a1f3e43058dbf546c546af9f330d8d03  .github/workflows/staging-verify.yml
0e7d3b4855ed8140918200124c356961c0e0a99ca1513b365f4c82b7f0de126c  backend/.dev.vars.example
a9a3082c4e14031cf9da17d6392305c17e745f47f993bd44f1e11ecb63d37f2c  backend/README.md
14d9c6535395514af939a55870563da43f338bfd53ca8552d1c2a840b30c0c5e  backend/migrations/0001_init.sql
1d9ea0029fbf274f509cea8eeba7cdd4a5b6d09d919f443694b4d23d7015cd10  backend/migrations/0002_seed_defaults.sql
cd1c9def222e4194de53d9462adbe651a716f1d689e20c57891b6ba59ffa65fb  backend/migrations/0003_circuit_window.sql
be273daaa08d0433b07c32b3dab970ccab2fd345e9f7404059b347312651de79  backend/package.json
5145d8870b2989d0060d9236e1e10182f694c61fa9378babeea81545dd87d1da  backend/pnpm-lock.yaml
d11769adc10255526d664b8c281b82ade7f8044fb4582bd7ba1bd1ae5d289110  backend/pnpm-workspace.yaml
7bbdc4bdaf67b75a414aa473d3f0d2277a7b5ff4b644fcb8e46f8b4a9025135c  backend/src/adapters/adapter.interface.ts
a1efae0e6cca7a0f02be20e76b11e1a40c96f33ce4196585f30e936562e243ac  backend/src/adapters/cerebras.adapter.ts
9582602dade3cbceccb0784568fda1a94e52d81b12241a3c1c9b438a5470aa7c  backend/src/adapters/gemini.adapter.ts
aadbe7ac9bf1d8d4ff0d19406fdeb599b1567e6eb1c1d6dec24c6d244760a29c  backend/src/adapters/generic-http.adapter.ts
5c87e99aa7388fcd239ea9be5285298209426ea86dc976e6f561fe05ebef835e  backend/src/adapters/groq.adapter.ts
f2caf61ab1c65f55ec130a64b3aac66e0338adecab915744f9c1ef579c72e22d  backend/src/adapters/index.ts
9ce6c666f34361ab06bf752e893ed32d1579fdf39d5e6b570631825851bd43c3  backend/src/adapters/normalize.ts
7fe3121d02a48e7e1905d42b85acae14b86ecfced7b1a4846c456c4ddbc9e1bb  backend/src/adapters/openai-compatible.adapter.ts
db9245042490609880fb863a05c9c444ba0c879fc2a64767db62178c3c4612ea  backend/src/adapters/openrouter.adapter.ts
6c5cb9d7ddced6ef2637a8e3f94d606ac01a8784ea95f3f7e1ecc4de5006b68b  backend/src/adapters/streaming.ts
f462f9d01c5ada61fb05c9fe4b3fdb94983e4de30543471b15d8b32e0d94a6d7  backend/src/container.ts
d6c99c60c6a0b6fc66b2053609b76aa6acb67eb9340101c30fc089d4ecbace3b  backend/src/index.ts
0d02ca13b18429f24bad0f4640002090bc41f16f5b680545d06890d8cba85bcd  backend/src/middleware/auth.middleware.ts
fff121567f188cf87f9fb04aa855518189398d895ed273a326686a443e224088  backend/src/middleware/cors.middleware.ts
9f09200842af9f07ab3e5defa58f6fb1b9ce8318286c9d9e2507a26572bad0c3  backend/src/middleware/error.middleware.ts
d029c54ce6c611d3e2b739ff73ee84da5709e194c3120b587847707c5eabed67  backend/src/middleware/rate-limit.middleware.ts
7aeedcd29fe54cb74bf00c4685509814215db683f513555f44bdb5fe08873a6c  backend/src/middleware/request-id.middleware.ts
c89d03cdcf5b92624eeec475230c24c9c18aca0413b7b312a8f7828810e535ec  backend/src/middleware/validation.middleware.ts
52b29ab83d3c86dab756fc8310859a3ad704e7dbf8a059c38d5a1b376d994cd4  backend/src/repositories/alerts.repository.ts
5252e044c8ca7dbafb1a93d7fc6a4ca17912f688d45f1acb161ef0fdf204bc34  backend/src/repositories/audit.repository.ts
e890a298945b7505d380b943e1d97b24ec68275ba0d7e57f2bebab0c3affbdfc  backend/src/repositories/credentials.repository.ts
55358cab78092e8b3d3e40463bc88f95a0f016e326651305d71aeba10ec31a07  backend/src/repositories/fallback-groups.repository.ts
10758158a089414b6e1df013679f333662d0af1ed6081dcce91dd01884a3173b  backend/src/repositories/keys.repository.ts
386ed3b7965822defef737556ea801c502faaf55dae382225e79b45a77d64210  backend/src/repositories/models.repository.ts
f3fd236207456ad11875e14a606e40abfbdecbc262cdd324d27f26250574ea25  backend/src/repositories/providers.repository.ts
0b40d47d53548eb9ff62f68025f6de379d103ae11db6fff9388b71b25454d508  backend/src/repositories/rate-limit.repository.ts
88cecf046989a9685c65963ca6ddca16b4c95a149698df5ffeade4cbead355fb  backend/src/repositories/routing.repository.ts
5df9333c8c58101d57cc6a8135cebe82787e82ab0d3e6a974307be3c6ba5fa91  backend/src/repositories/settings.repository.ts
a4a278523f5e11c7597e576bcc22455805eebcca7b40e1bdcc7a66ac7eaffe49  backend/src/repositories/usage.repository.ts
f9e9663dce46ac5f557315679524f7f2d34f1de9cc325fb42dd2992960db8d26  backend/src/routes/admin/alerts.routes.ts
61d26051039c5c99945c96690faf36cf23273e3666920f9de0465cf853041af8  backend/src/routes/admin/audit.routes.ts
9aa72067995ae8146ce8af0dae3ca3d83b16c4d47efce1b1b294defcaacb56c1  backend/src/routes/admin/backup.routes.ts
ffc134cb0097e5c6a994d12bd14e5bfd38f1e74f95f247374a6782e98c52460a  backend/src/routes/admin/credentials.routes.ts
ccc5652301c78895734b4f2bac5646011ae14a45bd1ffb89b351c2346c6dcaa2  backend/src/routes/admin/dashboard.routes.ts
9cbebd3dd35acb921a7106f180011fa7b580ac1302bca0e942c6335807904820  backend/src/routes/admin/diagnostics.routes.ts
fafa1a8a2aa2255c90371b1e2d42d0262e85f00fa6a2fec8c13496389e60c084  backend/src/routes/admin/groups.routes.ts
5e19eb9bcc60efc8ec1c65ff0767dc9c213d4547c942a6c9646eacb23fee26af  backend/src/routes/admin/hosting.routes.ts
792ae3a13d50a09bee9ce6f64d1ef0dbc343a362999dc013cef3e9dac9d72f08  backend/src/routes/admin/keys.routes.ts
994f495d6afff6b78b4388e5d606706eefec65bdffb897ca09e7be9e381317c2  backend/src/routes/admin/models.routes.ts
3740f181a95266f4d9e9314ea39a783510a26c4363713244ab96c670bacc5c4e  backend/src/routes/admin/providers.routes.ts
1bce233867ef78e584f4da662f8f1e370e9bab06e38fca4d71821d49282ea332  backend/src/routes/admin/routing.routes.ts
73538710b60ffb2f2defac1da0b00e3df8a1208f5dc7dd633cd069659e449065  backend/src/routes/admin/session.routes.ts
54533b37911ece26f2670bc98ce14a3cecdf552faa5737918ff591b67dddac64  backend/src/routes/admin/settings.routes.ts
ec5cec521d66363ce4cb6f2cbd15497f03afd519709770d76c7f378dd99fcf21  backend/src/routes/admin/usage.routes.ts
f734c8df62f12f9356c52ff5cabbcad8df20b99d6bdb9b337611243f04b92045  backend/src/routes/gateway.routes.ts
5476078cdf71ef2fc7067f76467c7055ed081db890aed0e4b0053bf2bd31c43a  backend/src/routes/health.routes.ts
df96ecc452a25f27331a4b9a94832b62cf59cb0115b75c460e667e8e1ef1c354  backend/src/routes/models.routes.ts
02e7c2262ab7cdee475f5fc428c52e8984d0d57f4e7ea22abb199d8f0ec309ff  backend/src/schemas/admin.schema.ts
db9ae91041b072e330e84f2bbf563e6bc72d3ae4aaaaa950103d2d5d422a1251  backend/src/schemas/gateway.schema.ts
45fcb48a2c41eddca8693393273f484751bb21362d226be3a514247e7f115853  backend/src/services/alerts.service.ts
0df8f56e65db91da3de9b9807cbea4c5179ec7b3f1ebd877167a14299320c47c  backend/src/services/audit.service.ts
e2af13531ac1b6e1ee4faf87f4acdca28671555d19175b8ca8b099c3e3bfdafe  backend/src/services/auth.service.ts
eac8837d843ba8844c3f4edbfa3e50dcbd0b0f6a36ae2b463cf9fd3c6c38d02c  backend/src/services/backup.service.ts
6c046210b3ad0ed48bf1025b9e884d1dce4c7f35070bdad9be63210d46648010  backend/src/services/cache.ts
65d12936885a4ba288825a99a808c8d719ad129ee374dcd22625d7bfcea68460  backend/src/services/credential.service.ts
922ed53af788d726f443d0680dae48c17e2849e490a74af7a9df060c1e948eff  backend/src/services/cron.service.ts
6cd08962dc04e7707755e5e8f9b0396a0c2c7d70f995fe22cbe20e2429fe2dc8  backend/src/services/encryption.service.ts
d7f44edd46fd25345825105cca2e39d635c1c79004a5c56f83826246e8e34058  backend/src/services/execution.service.ts
babfbb0a80bd1d6ecdf76ff4d99e5b6b01a998362edad6e9056e0f60e0bd5e4c  backend/src/services/fallback-group.service.ts
ddd882a583d7388bf42e46cd55d9538925282461e58eff2d0ad07a92323f08a4  backend/src/services/fallback.service.ts
d920771e4c17bc1239d68aa74e9b1fe6b99675f16da5512741715f6988cd7a46  backend/src/services/gateway-key.service.ts
2d13c4850dcc0689a9c4f519fbca051dc9aa403d409da833b9c877ac7dc0b3ef  backend/src/services/health.service.ts
310ed805da84bb37af87f27219f5baa0e6f49dd5e8e493933427a3b90bc87832  backend/src/services/hosting-metrics.service.ts
c7122577a5e1e138db89f0279daf1fd56c608bd4e9da50b9a0eb5c3b9f50c278  backend/src/services/model.service.ts
bae7677350fc10cfd83656eea844ebb5662cfda42b7e811bf8d44d7262328450  backend/src/services/provider.service.ts
a924bd12fc54b9e440764d6d24e162a8c92e533243d358dce3fb724f3d6f5742  backend/src/services/quota.service.ts
530b1c49e9254e5ac2c4443624ced04911d3dc9f524dbb52d48337e8cc40d52f  backend/src/services/rate-limit.service.ts
83e03f962a6622150c68c1f28e3a27d4e860bbe6d34daec1c9cfafa40abfca78  backend/src/services/routing.service.ts
e6602c3274e7627f58ac96ed4ae7b2d1a3f29b6816ad5772fc067cdeb5ac672a  backend/src/services/settings.service.ts
ed46ee79c48374d09cea0ce2a1c18e3aa094d5b754f81a412d785347c5176800  backend/src/services/usage.service.ts
12264aeb8db686818dc8373ede04217e5a474bb9c6af240cc90136009f26aec1  backend/src/types.ts
a6f7f4e2f88507a93f936ce304ea5d004f481443f2567ca54e9183259ff87124  backend/src/utils/crypto.ts
14e9e5d71d12f4a7c72d7e1207806177d81411741691bc2cf90d76ea4becc37a  backend/src/utils/errors.ts
0f12f83657566060cb6376acad96f07495f741a4c5666db08f2ab88d39546db8  backend/src/utils/public-suffix.ts
1e4b484d600c27480b610ad6d3a06474dcea08b9fd2ed4f88fa5aa69ff359524  backend/src/utils/redact.ts
3a8e18dfc8c74d173ac8e90944a92e57ab0ab0eebddb901fadccc37edcd00294  backend/src/utils/ssrf.ts
d943e03223c1b3222ed104b9af9a852e6ee2c6db711481771272ee8355de6cb4  backend/src/utils/time.ts
4079b362da459f94e496e19556ff00df7144b1c94da437eb6f8db14b7575a827  backend/src/utils/tokens.ts
5c9d068fa666d2e8852bcf8e19d02f2e349478229a540d7f4a277ea1ae4a4efe  backend/tests/adapters.test.ts
9b36898530fe2769166123c34d0e98212a1287e7dc93cae7e61edd11f5aeac3e  backend/tests/admin-crud.test.ts
50bf1052e30944d18b8ac4d82d4c45ff5d5a39bea7aeb4b7aedab886f42bbd36  backend/tests/crypto-security.test.ts
068a1f94d0c2ce32350b477b3ec18945cc117d8f3daead6da12319794f178fa1  backend/tests/fixtures/providers/cerebras.json
e3aaac0d1685600304ee930d0bf0a7af47d9f0cb7522c654bbee338e9354c13d  backend/tests/fixtures/providers/gemini.json
c1f3634ae850e7a15c70c8c4297df1c34b837092b2170c604af3b3ed816410f6  backend/tests/fixtures/providers/generic-http.json
dfcb145af0922b5669f7e91955575ba4e48c099eb611f7c72c03fd8f89d3ab1c  backend/tests/fixtures/providers/groq.json
a39527386de636610e3ff2d84ed214d8c995116b8dfcd7673ef9bdc2f2670208  backend/tests/fixtures/providers/openai-compatible.json
b66173ce83960d9ccfa46d6663b37403013b0614b029db8f84c855052d308058  backend/tests/fixtures/providers/openrouter.json
2fd536d430494c98fbed03deacfa6847a8be9a6850e5a9b22641cb5c695192d7  backend/tests/helpers/d1-sqlite.ts
af080b9b43768b3da644097e45ea186d6ff2f8a400962a2f8faf87faa6d1b218  backend/tests/helpers/kv-memory.ts
a682978f478184a712ef00b442575690aeeda275d75044bbf78198d77737d6b2  backend/tests/helpers/mock-fetch.ts
d36e379801e9a6edc357f4e1854eb66cb37e54dce62b1c8d7ee168833d9b8e16  backend/tests/helpers/node-sqlite.d.ts
d4b5c75b3eaa0819b9811e95a6d5935fe75f42452caebb590413994478340475  backend/tests/helpers/test-env.ts
23944eb2967e1c32f74cf419846341495058e01094ea2453447bed11fcfa6027  backend/tests/migrations.test.ts
97d349cbd5156c82a841a8cfce654907b05f0749e307ccedffc05eda4414382a  backend/tests/phase22-hardening.test.ts
97d1ec68a090a663b5ed5df8f3684220b5c2a14bdbcb32dcdc3c2d85e924b7f4  backend/tests/phase23-regression.test.ts
e7e69da6bba2484fefd8c8ea9e138157f226021cecbeaf1e3af36e1714f52d2f  backend/tests/rate-limit-and-budget.test.ts
fe18400c03d51cc34ce92ed9dbd815b83bc8c9e4c291262fffab6ab67731d005  backend/tests/routing-fallback.test.ts
e25d71a9ae85247a697c03eea485733ed738c3ce987f984e736867b33660cc28  backend/tests/workers/workerd-smoke.test.ts
b017da49255aa3fbad5ee5dd1124a545e195a31227a67861797dff3e77626811  backend/tsconfig.json
6a6b50848a632b8ec99010e62d2665e066be7649a007c5ddc1c9734320218750  backend/tsconfig.test.json
73e527ff4e38b83f5f80338df1e592fce89479edccf9fb4ae78a4b181829af25  backend/vitest.config.ts
cb7011988174388b531b1641de779363145f039c9f498491ade612f1233a71cb  backend/vitest.workers.config.ts
b9dbcd05810db73b31e9acdcc728065a831cbb5bb597698660d7995c25c77120  backend/wrangler.toml
```
