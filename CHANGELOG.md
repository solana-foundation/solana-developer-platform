# Changelog

## [0.93.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.92.0...v0.93.0) (2027-01-02)

### Features

* **earn:** show every stablecoin amount in dollars ([#3385](https://github.com/solana-foundation/solana-developer-platform/pull/3385)) ([6f6af49](https://github.com/solana-foundation/solana-developer-platform/commit/6f6af49f19e0aa3d7c7a6c45b29c19c855030954))
* **earn:** say when a provider never reports an order ([#3353](https://github.com/solana-foundation/solana-developer-platform/pull/3353)) ([ba420b2](https://github.com/solana-foundation/solana-developer-platform/commit/ba420b24591097eb4b262d370238aeab78b22feb))
* **earn:** total customer deposits, withdrawals and fees by period ([#3375](https://github.com/solana-foundation/solana-developer-platform/pull/3375)) ([7a02b54](https://github.com/solana-foundation/solana-developer-platform/commit/7a02b54caea244ad17c61ffc32697e81a63dffd1))
* **web:** smooth the first sign-in and organization step ([#3390](https://github.com/solana-foundation/solana-developer-platform/pull/3390)) ([0ae0dc5](https://github.com/solana-foundation/solana-developer-platform/commit/0ae0dc5beee5983d3f9740c86589f39725d32723))
* **earn:** record the network fee each transaction paid ([#3355](https://github.com/solana-foundation/solana-developer-platform/pull/3355)) ([80cc884](https://github.com/solana-foundation/solana-developer-platform/commit/80cc884c2103e279ab3a2d60e8ec28240fd146ce))
* **web:** ask each organization to accept updated Terms of Use ([#3379](https://github.com/solana-foundation/solana-developer-platform/pull/3379)) ([4b6c5d1](https://github.com/solana-foundation/solana-developer-platform/commit/4b6c5d17c34c696bca27c79031025a1809d2f66d))
* **earn:** show dollars, a wallet filter and UTC times in Activity ([#3356](https://github.com/solana-foundation/solana-developer-platform/pull/3356)) ([eee83af](https://github.com/solana-foundation/solana-developer-platform/commit/eee83af1d8867ed0d64490f15bd17c53ed1bf88c))
* **earn:** cancel pending withdrawals through one API and screen ([#3374](https://github.com/solana-foundation/solana-developer-platform/pull/3374)) ([8077274](https://github.com/solana-foundation/solana-developer-platform/commit/80772741f12488b6b48f3f4daa6b1a4e79318853))
* **earn:** classify deposit and withdrawal preparation failures ([#3361](https://github.com/solana-foundation/solana-developer-platform/pull/3361)) ([a005c82](https://github.com/solana-foundation/solana-developer-platform/commit/a005c828c5b7a34607e3cf68c9c92ab6140f1c70))
* **web:** add No wallets API keys, an Earn Activity empty state and a header blur ([#3364](https://github.com/solana-foundation/solana-developer-platform/pull/3364)) ([017d937](https://github.com/solana-foundation/solana-developer-platform/commit/017d93786c5c8da7568327f08acb69c6b970ba79))
* **earn:** expose custody transaction reviews ([#3349](https://github.com/solana-foundation/solana-developer-platform/pull/3349)) ([334c46d](https://github.com/solana-foundation/solana-developer-platform/commit/334c46de9c1aa323af2beff8f4ec1e81ddbb041e))
* **web:** link activity records and show Earn customer IDs across views ([#3354](https://github.com/solana-foundation/solana-developer-platform/pull/3354)) ([161c56c](https://github.com/solana-foundation/solana-developer-platform/commit/161c56c5c67f9f9c9bee77fa4547a6399f5c65d5))
* **earn:** separate customer activity from treasury and retain wallet history ([#3341](https://github.com/solana-foundation/solana-developer-platform/pull/3341)) ([84a7061](https://github.com/solana-foundation/solana-developer-platform/commit/84a7061aba4b0d3e3038dabac0c79eea40fd90d8))
* **earn:** read Veda vault TVL from Veda's partner API ([#3343](https://github.com/solana-foundation/solana-developer-platform/pull/3343)) ([f40b32f](https://github.com/solana-foundation/solana-developer-platform/commit/f40b32f7216638a68dbd24c9eada8121b28c676c))
* **earn:** support opt-in Kora sponsorship for embedded wallets ([#3342](https://github.com/solana-foundation/solana-developer-platform/pull/3342)) ([8f65f8a](https://github.com/solana-foundation/solana-developer-platform/commit/8f65f8ab44917471d435bcde81287f63db0946d5))
* **earn:** exempt Veda from the mainnet TVL check ([#3339](https://github.com/solana-foundation/solana-developer-platform/pull/3339)) ([b30262a](https://github.com/solana-foundation/solana-developer-platform/commit/b30262afaf1b7c2e46dc405e134a2700420b8565))
* **earn:** exempt Plume from the $10M mainnet TVL floor ([#3338](https://github.com/solana-foundation/solana-developer-platform/pull/3338)) ([9dbc9a4](https://github.com/solana-foundation/solana-developer-platform/commit/9dbc9a45d521278fdcbc62f9caa9b6c7f6bc929d))
* **earn:** mainnet sponsorship for Hastra, Plume and Veda ([#3334](https://github.com/solana-foundation/solana-developer-platform/pull/3334)) ([4143bc2](https://github.com/solana-foundation/solana-developer-platform/commit/4143bc2d5327d692b79faa508d949f47184ac83f))
* **earn:** offer Hastra PRIME on mainnet, with request-PDA and liquidity fixes ([#3327](https://github.com/solana-foundation/solana-developer-platform/pull/3327)) ([9c1754a](https://github.com/solana-foundation/solana-developer-platform/commit/9c1754a59701af49e8a32bd8ee8c048536b6ccd9))
* **earn:** review Plume's jurisdiction rule from Nest's restriction list ([#3322](https://github.com/solana-foundation/solana-developer-platform/pull/3322)) ([5b39d0f](https://github.com/solana-foundation/solana-developer-platform/commit/5b39d0f24aa0d2f15b55493914dd0b90cb458b8c))
* **earn:** fall back to v1 when a strategy transaction can't fit v0 ([#3323](https://github.com/solana-foundation/solana-developer-platform/pull/3323)) ([9f262dd](https://github.com/solana-foundation/solana-developer-platform/commit/9f262dd5233f4fc27abf99c8b176f4fbb09a54df))
* **payments:** record sends signed outside SDP and read the wallet page from the ledger ([#3319](https://github.com/solana-foundation/solana-developer-platform/pull/3319)) ([5c17567](https://github.com/solana-foundation/solana-developer-platform/commit/5c175678c00ee20638053dbc18fc263d9c2701d7))
* **earn:** add an entitlement to relax API geofencing ([#3318](https://github.com/solana-foundation/solana-developer-platform/pull/3318)) ([3861345](https://github.com/solana-foundation/solana-developer-platform/commit/386134539775877724a146fc417e710f2c07853c))

### Bug Fixes

* **earn:** show a full withdrawal as a strategy's last transaction ([#3398](https://github.com/solana-foundation/solana-developer-platform/pull/3398)) ([d947d86](https://github.com/solana-foundation/solana-developer-platform/commit/d947d86700a768f971aa8fc95cf85e34114481a7))
* **earn:** show one short status per movement on every surface ([#3386](https://github.com/solana-foundation/solana-developer-platform/pull/3386)) ([74c8916](https://github.com/solana-foundation/solana-developer-platform/commit/74c89163b702f8fb5b39dada40713a7c04d9ed23))
* **earn:** record a discovered-share exit after the deposit it spends ([#3298](https://github.com/solana-foundation/solana-developer-platform/pull/3298)) ([e9e6aa7](https://github.com/solana-foundation/solana-developer-platform/commit/e9e6aa724b735a1cc0967a1df459224c4ca3fd62))
* **earn:** simpler Earn API docs, closed-position and retry fixes ([#3387](https://github.com/solana-foundation/solana-developer-platform/pull/3387)) ([d62390e](https://github.com/solana-foundation/solana-developer-platform/commit/d62390efb57e9012e124008b5d49d102ff4b5ca7))
* **earn:** alert on APY/TVL anomalies only for shelf strategies ([#3392](https://github.com/solana-foundation/solana-developer-platform/pull/3392)) ([bdbe8cf](https://github.com/solana-foundation/solana-developer-platform/commit/bdbe8cf1fb644420aada2b9f7a70f4e2d59a0db6))
* **earn:** recheck WisdomTree fund pauses before deposit broadcast ([#3382](https://github.com/solana-foundation/solana-developer-platform/pull/3382)) ([ba60135](https://github.com/solana-foundation/solana-developer-platform/commit/ba60135343b407d985c8d17064c56273076f90f5))
* **earn:** say Checking outcome in Strategies once a request closes ([#3358](https://github.com/solana-foundation/solana-developer-platform/pull/3358)) ([f0cf518](https://github.com/solana-foundation/solana-developer-platform/commit/f0cf51887b35e47277e97129243707e1a00d02cb))
* **earn:** classify Veda mainnet PRIME vaults as RWAs ([#3381](https://github.com/solana-foundation/solana-developer-platform/pull/3381)) ([a5ba03d](https://github.com/solana-foundation/solana-developer-platform/commit/a5ba03dd19e6765cf58373961595a7ee3a152be4))
* **earn:** let Kora sign sponsored Veda deposits and withdrawal requests ([#3380](https://github.com/solana-foundation/solana-developer-platform/pull/3380)) ([7d34ee6](https://github.com/solana-foundation/solana-developer-platform/commit/7d34ee63fd2fa8d5b17d0dd34f5a1b599c343cbd))
* **earn:** attribute yield proportionally and isolate reopened positions ([#3351](https://github.com/solana-foundation/solana-developer-platform/pull/3351)) ([faa577f](https://github.com/solana-foundation/solana-developer-platform/commit/faa577f56f31e6c25425ffcb8f8285c5e8df75e5))
* **api:** publish the deployment URL and OpenAPI response headers ([#3363](https://github.com/solana-foundation/solana-developer-platform/pull/3363)) ([d51a5bd](https://github.com/solana-foundation/solana-developer-platform/commit/d51a5bd04d996c87e4187ba0d7eae54f92db7c68))
* **earn:** reconcile Veda solver payouts from finalized receipts ([#3347](https://github.com/solana-foundation/solana-developer-platform/pull/3347)) ([3ebed4a](https://github.com/solana-foundation/solana-developer-platform/commit/3ebed4a92fe7740775db9ee62a55886476f239e4))
* **api:** report the effective request quota in rate limit headers ([#3360](https://github.com/solana-foundation/solana-developer-platform/pull/3360)) ([55fa6b3](https://github.com/solana-foundation/solana-developer-platform/commit/55fa6b396bbf2dfad6fe7122e65f4044560cc5d5))
* **api:** accept case-insensitive Bearer schemes ([#3362](https://github.com/solana-foundation/solana-developer-platform/pull/3362)) ([dacde69](https://github.com/solana-foundation/solana-developer-platform/commit/dacde6998012073e4826e074e8a663d2d21f98cc))
* **earn:** validate owner filters and reject unusable signers early ([#3350](https://github.com/solana-foundation/solana-developer-platform/pull/3350)) ([8a54f5f](https://github.com/solana-foundation/solana-developer-platform/commit/8a54f5f4e533f3e7d2bf9973ff8810c3ddb790b0))
* **earn:** distinguish proven transaction expiry from execution failure ([#3359](https://github.com/solana-foundation/solana-developer-platform/pull/3359)) ([cabe519](https://github.com/solana-foundation/solana-developer-platform/commit/cabe51946d343ba5f73a08356a14e6410e1294f8))
* **api:** distinguish edge rejections from API quota errors ([#3346](https://github.com/solana-foundation/solana-developer-platform/pull/3346)) ([b74ace5](https://github.com/solana-foundation/solana-developer-platform/commit/b74ace54397d8e7911a269f68cefe0b6106b9428))
* **docs:** allow automated reads of public discovery resources ([#3345](https://github.com/solana-foundation/solana-developer-platform/pull/3345)) ([27436a9](https://github.com/solana-foundation/solana-developer-platform/commit/27436a9377de38016c8c4c4cb86d6ae8bff8b763))
* **earn:** build queued and par withdrawals from the planner's quote ([#3357](https://github.com/solana-foundation/solana-developer-platform/pull/3357)) ([c851952](https://github.com/solana-foundation/solana-developer-platform/commit/c85195272686d5cc03e42e43b5ce3ab1d70dd483))
* **earn:** resume activity refresh on focus after Load more fails ([#3352](https://github.com/solana-foundation/solana-developer-platform/pull/3352)) ([ca0598b](https://github.com/solana-foundation/solana-developer-platform/commit/ca0598b5866d83728bb0aec25bfa9ddcacc8d8d6))
* **earn:** let Kora sign sponsored Hastra par requests from PRIME ([#3344](https://github.com/solana-foundation/solana-developer-platform/pull/3344)) ([35143b9](https://github.com/solana-foundation/solana-developer-platform/commit/35143b9f44ddea7a53cd4593166865abb3a62267))
* **earn:** gate WisdomTree deposits on the soulbound token alone ([#3348](https://github.com/solana-foundation/solana-developer-platform/pull/3348)) ([056538b](https://github.com/solana-foundation/solana-developer-platform/commit/056538b184be778ae5752dd6b1e97dcbef0b0b84))
* **web:** say Est. earnings and Not published in Earn ([#3340](https://github.com/solana-foundation/solana-developer-platform/pull/3340)) ([c89a71b](https://github.com/solana-foundation/solana-developer-platform/commit/c89a71ba1ecae84f59a1f74122afcca23dd3329d))
* **web:** align Earn and dashboard guidance with available actions ([#3335](https://github.com/solana-foundation/solana-developer-platform/pull/3335)) ([4b13d37](https://github.com/solana-foundation/solana-developer-platform/commit/4b13d37f041a790b7b88015055ae517c81a907e3))
* **web:** remove redundant dashboard copy and simplify Earn deposits ([#3333](https://github.com/solana-foundation/solana-developer-platform/pull/3333)) ([96ee090](https://github.com/solana-foundation/solana-developer-platform/commit/96ee090fc926955f296ced4887838940d66b3102))
* **web:** one amount rule for display, one for review screens ([#3320](https://github.com/solana-foundation/solana-developer-platform/pull/3320)) ([2b83ee8](https://github.com/solana-foundation/solana-developer-platform/commit/2b83ee8bbc008fe76fc7f8b2f623457931bd35fa))
* **web:** fix the five Activity review findings, with a queued payout's movement on its operation ([#3321](https://github.com/solana-foundation/solana-developer-platform/pull/3321)) ([36219d4](https://github.com/solana-foundation/solana-developer-platform/commit/36219d48c179257436ad6d457afc66fb93ab1323))

### Refactors

* **web:** remove the dashboard fetch patch and API debug logs ([#3389](https://github.com/solana-foundation/solana-developer-platform/pull/3389)) ([9d4972d](https://github.com/solana-foundation/solana-developer-platform/commit/9d4972d54756ec837d61ef3f56a4602ad83d98da))

### Maintenance

* **deps:** upgrade vulnerable packages and GitHub Actions ([#3397](https://github.com/solana-foundation/solana-developer-platform/pull/3397)) ([e171dfe](https://github.com/solana-foundation/solana-developer-platform/commit/e171dfef7aa47f9058f41c0843e08425abc5f6b9))
* **db:** list main's shipped 0338 pair with the migration-number exceptions ([#3388](https://github.com/solana-foundation/solana-developer-platform/pull/3388)) ([8fb0051](https://github.com/solana-foundation/solana-developer-platform/commit/8fb005138cacc27d83fc98379dbb7e56f34d663e))
* **web:** expect two-place share amounts in Activity results ([#3329](https://github.com/solana-foundation/solana-developer-platform/pull/3329)) ([2c7ef86](https://github.com/solana-foundation/solana-developer-platform/commit/2c7ef8676d645c16a053734b1ef65b8b3145ef1f))

## [0.92.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.91.1...v0.92.0) (2026-12-18)

### Features

* **safe-proxy:** hold platform provider keys only where a served cluster allows managed custody ([#3317](https://github.com/solana-foundation/solana-developer-platform/pull/3317)) ([f64f0f0](https://github.com/solana-foundation/solana-developer-platform/commit/f64f0f0c1790d756abe131ed9ad65feb81e77acc))
* **earn:** no default payout minimum on vault withdrawals ([#3310](https://github.com/solana-foundation/solana-developer-platform/pull/3310)) ([b071706](https://github.com/solana-foundation/solana-developer-platform/commit/b071706a909c004235243dd2d92f7817ac6ead6d))
* **earn:** pay withdrawals out in another stablecoin ([#3296](https://github.com/solana-foundation/solana-developer-platform/pull/3296)) ([23717bd](https://github.com/solana-foundation/solana-developer-platform/commit/23717bd98b2150fe4819647c8a1958f7ba1f4408))
* **web:** one Activity view across SDP, read from the ledger ([#3313](https://github.com/solana-foundation/solana-developer-platform/pull/3313)) ([a03f5bc](https://github.com/solana-foundation/solana-developer-platform/commit/a03f5bc2f41651a4c3d9c28e06aee020e283cc1a))
* **payments:** record wallet deposits in the activity ledger ([#3311](https://github.com/solana-foundation/solana-developer-platform/pull/3311)) ([577cda4](https://github.com/solana-foundation/solana-developer-platform/commit/577cda4a3ed67039f05125e3e322ad5b06f30bd1))
* **solana:** build v1 transactions behind a release switch, off ([#3259](https://github.com/solana-foundation/solana-developer-platform/pull/3259)) ([5e45080](https://github.com/solana-foundation/solana-developer-platform/commit/5e450803eb4737369993e7833a1abee00aca662b))
* **earn:** recover deposits and withdrawals broadcast by wallets ([#3287](https://github.com/solana-foundation/solana-developer-platform/pull/3287)) ([5651270](https://github.com/solana-foundation/solana-developer-platform/commit/56512705e011bebd16a4ee1f4d56302018f71d6e))
* **custody:** show outbound IP addresses during provider setup ([#3301](https://github.com/solana-foundation/solana-developer-platform/pull/3301)) ([ae1f50c](https://github.com/solana-foundation/solana-developer-platform/commit/ae1f50c9d666dd5b6383bc9692d5b90ddc1e422d))

### Bug Fixes

* **payments:** settle a payment request on its recorded movement ([#3312](https://github.com/solana-foundation/solana-developer-platform/pull/3312)) ([85f9309](https://github.com/solana-foundation/solana-developer-platform/commit/85f9309a0da08046599b7422b78ffed9a29f6993))

### Documentation

* **earn:** say where withdrawal slippageBps is enforced ([#3304](https://github.com/solana-foundation/solana-developer-platform/pull/3304)) ([41d769f](https://github.com/solana-foundation/solana-developer-platform/commit/41d769f326fb8c9450fa421cd4b248ac972df7b6))

### Maintenance

* **api:** drop the unread CUSTODY_KMS_KEY_NAME setting ([#3316](https://github.com/solana-foundation/solana-developer-platform/pull/3316)) ([189c2c9](https://github.com/solana-foundation/solana-developer-platform/commit/189c2c9e7b2bbc6000f55ed150cda79aa522ef02))
* **node:** move to Node 24.24.0 for the December 2026 security release ([#3315](https://github.com/solana-foundation/solana-developer-platform/pull/3315)) ([3cb55eb](https://github.com/solana-foundation/solana-developer-platform/commit/3cb55ebe502ef68dfc591b21f6795b3dd51ced67))
* **payments:** decode a transfer event the deployed subscriptions program emitted ([#3294](https://github.com/solana-foundation/solana-developer-platform/pull/3294)) ([f97fc04](https://github.com/solana-foundation/solana-developer-platform/commit/f97fc042ec7abbc979b16ae3201af014a0e89635))

## [0.91.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.91.0...v0.91.1) (2026-12-17)

### Bug Fixes

* **i18n:** load homepage translations and restrict release catalog writes ([#3305](https://github.com/solana-foundation/solana-developer-platform/pull/3305)) ([885dcc1](https://github.com/solana-foundation/solana-developer-platform/commit/885dcc129b665dd5f19b2aa881989c26605b99b2))

## [0.91.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.90.0...v0.91.0) (2026-12-17)

### ⚠ BREAKING CHANGES

* **earn:** scope discovery to the project's cluster ([#3008](https://github.com/solana-foundation/solana-developer-platform/pull/3008)) ([9e5e1a5](https://github.com/solana-foundation/solana-developer-platform/commit/9e5e1a5ef4bc03cd6fce155f8579a82a24fb911b))
* **earn:** remove unused storage ([#2907](https://github.com/solana-foundation/solana-developer-platform/pull/2907)) ([c650665](https://github.com/solana-foundation/solana-developer-platform/commit/c650665284c1d407700f341ad536b09fe74a8766))
* **earn:** simplify core actions with async operations ([#2904](https://github.com/solana-foundation/solana-developer-platform/pull/2904)) ([6c4b486](https://github.com/solana-foundation/solana-developer-platform/commit/6c4b486989d9848dcaf01ed7a6f2d4f61a6035a6))

### Features

* **payments:** restore transfer observation migrations ([#3299](https://github.com/solana-foundation/solana-developer-platform/pull/3299)) ([3bbf8f6](https://github.com/solana-foundation/solana-developer-platform/commit/3bbf8f6e74ba0091bcf0e95b4514f3c8ed03f0a8))
* **earn:** point Veda PRIME at its replacement vaults ([#3300](https://github.com/solana-foundation/solana-developer-platform/pull/3300)) ([0012e47](https://github.com/solana-foundation/solana-developer-platform/commit/0012e47152abc1cff5cee7b44f606e613bd1f7e4))
* **payments:** record payment movements by instruction ([#3273](https://github.com/solana-foundation/solana-developer-platform/pull/3273)) ([31ebd76](https://github.com/solana-foundation/solana-developer-platform/commit/31ebd76235c22cff13e5387ce62f2e08eee2af72))
* **earn:** pause and resume deposits from backoffice ([#3289](https://github.com/solana-foundation/solana-developer-platform/pull/3289)) ([3b6269d](https://github.com/solana-foundation/solana-developer-platform/commit/3b6269dc4864688e9f3b0047aa7ce8fd2caf72d1))
* **payments:** settle payment requests in transfer-fee mints ([#3272](https://github.com/solana-foundation/solana-developer-platform/pull/3272)) ([327d31e](https://github.com/solana-foundation/solana-developer-platform/commit/327d31ebce039fc02b4bcb3a6fb72b8aebe9ee2c))
* **payments:** settle TransferCheckedWithFee payments to payment requests ([#3279](https://github.com/solana-foundation/solana-developer-platform/pull/3279)) ([d74f2a8](https://github.com/solana-foundation/solana-developer-platform/commit/d74f2a8fffeb7220555e72140da15c38639b752f))
* **earn:** report submitted deposits and withdrawals in toasts ([#3230](https://github.com/solana-foundation/solana-developer-platform/pull/3230)) ([4bfc141](https://github.com/solana-foundation/solana-developer-platform/commit/4bfc141c231480f12595f37c146344b8c788103a))
* **safe-proxy:** attribute requests to the calling organization ([#3283](https://github.com/solana-foundation/solana-developer-platform/pull/3283)) ([40d32f9](https://github.com/solana-foundation/solana-developer-platform/commit/40d32f95431267bf4218f71cd9ff7c2219f158dc))
* **safe-proxy:** the request log says whether a call used managed or customer credentials ([#3183](https://github.com/solana-foundation/solana-developer-platform/pull/3183)) ([61795c9](https://github.com/solana-foundation/solana-developer-platform/commit/61795c9f426c2d52f189f3297e7f99de30807979))
* **safe-proxy:** serve only the Solana clusters configured for the deployment ([#3263](https://github.com/solana-foundation/solana-developer-platform/pull/3263)) ([428e4d6](https://github.com/solana-foundation/solana-developer-platform/commit/428e4d6af83d2ba9edde5a9b70068c58f6abb8af))
* **earn:** watch customer balances after deposit preparation ([#3264](https://github.com/solana-foundation/solana-developer-platform/pull/3264)) ([32d12aa](https://github.com/solana-foundation/solana-developer-platform/commit/32d12aa24d3975afbaa75e87789f5e8c585b4365))
* **web:** mark Earn receipt tokens with their deposit token ([#3266](https://github.com/solana-foundation/solana-developer-platform/pull/3266)) ([a4ec027](https://github.com/solana-foundation/solana-developer-platform/commit/a4ec0271266228979f740d4b130494f03a5b5019))
* **custody:** execute Fireblocks program calls asynchronously ([#3176](https://github.com/solana-foundation/solana-developer-platform/pull/3176)) ([fabcc39](https://github.com/solana-foundation/solana-developer-platform/commit/fabcc391afdf6153de06b78d80e80ee28dca19f2))
* **earn:** gate Kora sponsorship for Jupiter Lend and funding swaps ([#3231](https://github.com/solana-foundation/solana-developer-platform/pull/3231)) ([76cf6aa](https://github.com/solana-foundation/solana-developer-platform/commit/76cf6aa6b091cffcc892b2173bfa81fe4d2ecf09))
* **web:** single-page New API key with roles and wallet search ([#3184](https://github.com/solana-foundation/solana-developer-platform/pull/3184)) ([75bbab9](https://github.com/solana-foundation/solana-developer-platform/commit/75bbab9df7c3313555b01c338f7127d6bfd61179))
* **custody:** a destroyed credential version is held for a day before it is wiped ([#3205](https://github.com/solana-foundation/solana-developer-platform/pull/3205)) ([f67aa5a](https://github.com/solana-foundation/solana-developer-platform/commit/f67aa5a185db601a1a3aff2fd6137ed6aaab35a8))
* **safe-proxy:** request log names the credential and the wallet each call used ([#3210](https://github.com/solana-foundation/solana-developer-platform/pull/3210)) ([2681cd0](https://github.com/solana-foundation/solana-developer-platform/commit/2681cd088a4b2b273a2eecffa268899abcb81e58))
* **earn:** sponsor eligible mainnet Kamino custody transactions ([#3186](https://github.com/solana-foundation/solana-developer-platform/pull/3186)) ([26dfadf](https://github.com/solana-foundation/solana-developer-platform/commit/26dfadffe8c14ac31cef99d5721d4ce24489bd01))
* **earn:** prepare RWA providers for mainnet surfacing ([#3189](https://github.com/solana-foundation/solana-developer-platform/pull/3189)) ([524e48c](https://github.com/solana-foundation/solana-developer-platform/commit/524e48c48d9038566b152393ac2bd761b31c7b42))
* **earn:** list expired withdrawal requests in Needs action (PRO-2711) ([#3179](https://github.com/solana-foundation/solana-developer-platform/pull/3179)) ([93efd33](https://github.com/solana-foundation/solana-developer-platform/commit/93efd33c91d9ee2a48575d2aba225993fee314cb))
* backfill Payment Request expiry into timestamptz ([#3175](https://github.com/solana-foundation/solana-developer-platform/pull/3175)) ([3f4977f](https://github.com/solana-foundation/solana-developer-platform/commit/3f4977f77de48d2cdf4924bd6541756ffdb02e39))
* **earn:** inline deposit and withdraw on strategy records (PRO-2680) ([#3174](https://github.com/solana-foundation/solana-developer-platform/pull/3174)) ([34145de](https://github.com/solana-foundation/solana-developer-platform/commit/34145defa2cd6a2547b39aedc5f6f965aa30c765))
* **custody:** Fireblocks CSR rows never hold key material ([#3158](https://github.com/solana-foundation/solana-developer-platform/pull/3158)) ([dced7e8](https://github.com/solana-foundation/solana-developer-platform/commit/dced7e855226632d26a266268da90ae658094bf1))
* **custody:** BYOK credentials are written and checked through Safe Proxy ([#3155](https://github.com/solana-foundation/solana-developer-platform/pull/3155)) ([8127a82](https://github.com/solana-foundation/solana-developer-platform/commit/8127a82d4eeec9270c2c3ed956a9bbf8dbfa6a1d))
* **custody:** every Privy and Fireblocks request goes through Safe Proxy ([#3154](https://github.com/solana-foundation/solana-developer-platform/pull/3154)) ([7bbb14c](https://github.com/solana-foundation/solana-developer-platform/commit/7bbb14c34361facf0065e19383cf30ebd3245a76))
* **api-keys:** searchable key list and a page for each key, edited in place ([#3146](https://github.com/solana-foundation/solana-developer-platform/pull/3146)) ([0ef9c39](https://github.com/solana-foundation/solana-developer-platform/commit/0ef9c39104063a7c0aa31cab27587092199a58ad))
* **api:** rotating an API key stops the old key immediately ([#3143](https://github.com/solana-foundation/solana-developer-platform/pull/3143)) ([b8d53c4](https://github.com/solana-foundation/solana-developer-platform/commit/b8d53c40216bdb963e3188466a4609026bab69ab))
* **api:** remove address screening ([#3152](https://github.com/solana-foundation/solana-developer-platform/pull/3152)) ([c8fe999](https://github.com/solana-foundation/solana-developer-platform/commit/c8fe999dcbdf1c033a9343a4c12c366ec7811d4b))
* **safe-proxy:** store customer credentials and forward with them ([#3116](https://github.com/solana-foundation/solana-developer-platform/pull/3116)) ([6244448](https://github.com/solana-foundation/solana-developer-platform/commit/624444890cdba79b63706ae366b7b8faea42d040))
* **api:** self-hosting is removed; managed and local are the deployment modes ([#3138](https://github.com/solana-foundation/solana-developer-platform/pull/3138)) ([b45dbcf](https://github.com/solana-foundation/solana-developer-platform/commit/b45dbcf170eabd07df70b9fd474a6980e804a89f))
* **api:** integrations get their own read permission ([#3150](https://github.com/solana-foundation/solana-developer-platform/pull/3150)) ([4459ebb](https://github.com/solana-foundation/solana-developer-platform/commit/4459ebb24985b91a6ce2f351f7d5f238102d3984))
* **earn:** rework the deposit dialog ([#3171](https://github.com/solana-foundation/solana-developer-platform/pull/3171)) ([f9448e1](https://github.com/solana-foundation/solana-developer-platform/commit/f9448e16b688da922f9636021415d9abb420b92b))
* **earn:** give each strategy a record page ([#3164](https://github.com/solana-foundation/solana-developer-platform/pull/3164)) ([1336bca](https://github.com/solana-foundation/solana-developer-platform/commit/1336bca9a60364c8d9de756cfd239650e512808e))
* **dashboard:** push background changes to open pages ([#3136](https://github.com/solana-foundation/solana-developer-platform/pull/3136)) ([daa4782](https://github.com/solana-foundation/solana-developer-platform/commit/daa4782077c9bcdb7f4bd37a83332ed695cea7ad))
* **wallets:** push live balances to the wallet page ([#3134](https://github.com/solana-foundation/solana-developer-platform/pull/3134)) ([6d2d1aa](https://github.com/solana-foundation/solana-developer-platform/commit/6d2d1aa4b9911793ce77f4f29e35f7b857dac506))
* **api:** price well-known tokens on devnet at their mainnet price ([#3133](https://github.com/solana-foundation/solana-developer-platform/pull/3133)) ([6525e54](https://github.com/solana-foundation/solana-developer-platform/commit/6525e54cd8eaabdd193ead637eedb138b09f3c04))
* **earn:** expose queued withdrawal state and dates ([#3157](https://github.com/solana-foundation/solana-developer-platform/pull/3157)) ([3c0f135](https://github.com/solana-foundation/solana-developer-platform/commit/3c0f1354373ceb1932aaf83d5d53eac6027d7222))
* **custody:** promote Fireblocks BYOK to beta ([#3123](https://github.com/solana-foundation/solana-developer-platform/pull/3123)) ([eed04d5](https://github.com/solana-foundation/solana-developer-platform/commit/eed04d504f4225314d537ddc95dd1d000620197f))
* **wallets:** open Get test funds from the wallet card's menu ([#3131](https://github.com/solana-foundation/solana-developer-platform/pull/3131)) ([9bf96fe](https://github.com/solana-foundation/solana-developer-platform/commit/9bf96fea3068809737c684c9709c593bc3e731fd))
* **earn:** build the Activity tab ([#3130](https://github.com/solana-foundation/solana-developer-platform/pull/3130)) ([d73c6f6](https://github.com/solana-foundation/solana-developer-platform/commit/d73c6f6a2f6b6082de371a10fc43de5d805f7a22))
* **earn:** build the Embed tab ([#3129](https://github.com/solana-foundation/solana-developer-platform/pull/3129)) ([14ed410](https://github.com/solana-foundation/solana-developer-platform/commit/14ed410369fedf958380894e5e8805547af08860))
* **earn:** build the Customers tab ([#3127](https://github.com/solana-foundation/solana-developer-platform/pull/3127)) ([9f7a24e](https://github.com/solana-foundation/solana-developer-platform/commit/9f7a24ecbac00279a4cd082a70d303628c77a1aa))
* **alerts:** let each admin choose which alert emails they get ([#3111](https://github.com/solana-foundation/solana-developer-platform/pull/3111)) ([6a2e2fb](https://github.com/solana-foundation/solana-developer-platform/commit/6a2e2fb48ded4ff0ba1b2f66269eef0fa38aef37))
* **earn:** build the Strategies tab ([#3121](https://github.com/solana-foundation/solana-developer-platform/pull/3121)) ([47f7298](https://github.com/solana-foundation/solana-developer-platform/commit/47f7298dfc9fe3fe0d58f0636ab9fdf409d054df))
* **earn:** add Jupiter Lend USDC market ([#3106](https://github.com/solana-foundation/solana-developer-platform/pull/3106)) ([c0c2057](https://github.com/solana-foundation/solana-developer-platform/commit/c0c20570492caa1256bc99dd0b7b413769510bfd))
* **markets:** rebuild the Markets overview ([#3113](https://github.com/solana-foundation/solana-developer-platform/pull/3113)) ([eef19dd](https://github.com/solana-foundation/solana-developer-platform/commit/eef19dd7f27730fa4ac9c73fcc82f8ee4e329630))
* **web:** rename the organization from settings ([#3104](https://github.com/solana-foundation/solana-developer-platform/pull/3104)) ([56af8a0](https://github.com/solana-foundation/solana-developer-platform/commit/56af8a0b76b4bd132e21161fff3f541a9a30e8a7))
* **custody:** answer transfer asset, destination, phase and account from the provider definitions ([#3082](https://github.com/solana-foundation/solana-developer-platform/pull/3082)) ([225d3da](https://github.com/solana-foundation/solana-developer-platform/commit/225d3dab8e18385553ebcd67d9491c30953bed7c))
* **earn:** find a View in Earn link's movement in one read ([#3090](https://github.com/solana-foundation/solana-developer-platform/pull/3090)) ([fc411cf](https://github.com/solana-foundation/solana-developer-platform/commit/fc411cf4da0ca1e641a21534d5ea193021ff97e2))
* **custody:** email admins when a wallet's provider policy refuses SDP ([#3096](https://github.com/solana-foundation/solana-developer-platform/pull/3096)) ([e03a023](https://github.com/solana-foundation/solana-developer-platform/commit/e03a023ebe53c9696f29f7888b818e968efbaf41))
* **earn:** serve cost basis and earned on positions ([#3085](https://github.com/solana-foundation/solana-developer-platform/pull/3085)) ([1465b3c](https://github.com/solana-foundation/solana-developer-platform/commit/1465b3c32765a5b950fd0d10907923387f359ebb))
* **wallets:** get devnet USDC and EURC from the wallet page ([#3064](https://github.com/solana-foundation/solana-developer-platform/pull/3064)) ([720090b](https://github.com/solana-foundation/solana-developer-platform/commit/720090b85e0e07a601a0e622863e31de21168ed4))
* **earn:** add Needs action, its tab count and the read stamp ([#3084](https://github.com/solana-foundation/solana-developer-platform/pull/3084)) ([fe01496](https://github.com/solana-foundation/solana-developer-platform/commit/fe01496add3dbaf16328dc9ac838cdcaaa424c1e))
* **earn:** redesign the Earn dashboard ([#3073](https://github.com/solana-foundation/solana-developer-platform/pull/3073)) ([d6bf76f](https://github.com/solana-foundation/solana-developer-platform/commit/d6bf76f43f0e8c651ae58ec0b213ada1f6dc869e))
* **earn:** quote network fees at review ([#3069](https://github.com/solana-foundation/solana-developer-platform/pull/3069)) ([024af3a](https://github.com/solana-foundation/solana-developer-platform/commit/024af3abb8150fd11fb493b13a07fee60ea6269f))
* **earn:** prepare the best withdrawal route, alternatives one step away ([#3050](https://github.com/solana-foundation/solana-developer-platform/pull/3050)) ([45340bc](https://github.com/solana-foundation/solana-developer-platform/commit/45340bc189c134dc5ac1f1565683da951a553e10))
* **earn:** serve Earn on stable to allowlisted organizations only ([#3056](https://github.com/solana-foundation/solana-developer-platform/pull/3056)) ([3ed3f46](https://github.com/solana-foundation/solana-developer-platform/commit/3ed3f463ff6130921e70ed45c7d9fce00b2c93f7))
* **earn:** surface RockawayX Kamino vault ([#3061](https://github.com/solana-foundation/solana-developer-platform/pull/3061)) ([8865b91](https://github.com/solana-foundation/solana-developer-platform/commit/8865b91677485ed1d19c3c13d502a9d0859c13e8))
* **earn:** move Northstar transfers through one dialog ([#3058](https://github.com/solana-foundation/solana-developer-platform/pull/3058)) ([b52fd37](https://github.com/solana-foundation/solana-developer-platform/commit/b52fd375de2bd0f7350bb18a9b45d528cb7bfcbb))
* **custody:** send Fireblocks transfers through SDP's own custody client ([#3023](https://github.com/solana-foundation/solana-developer-platform/pull/3023)) ([9a9df9d](https://github.com/solana-foundation/solana-developer-platform/commit/9a9df9d73f382e0874235b7aba091099a3ba2e58))
* **custody:** sign with Fireblocks through SDP's own custody client ([#3013](https://github.com/solana-foundation/solana-developer-platform/pull/3013)) ([1818aab](https://github.com/solana-foundation/solana-developer-platform/commit/1818aaba4e1c92edaeaff8da7931f3b0179f9639))
* **custody:** sign with Privy through SDP's own custody client ([#2994](https://github.com/solana-foundation/solana-developer-platform/pull/2994)) ([d3a96ed](https://github.com/solana-foundation/solana-developer-platform/commit/d3a96edfed2d5114cfb24b2844b9b8a4f97152e0))
* **custody:** add the custody provider client's shared pieces ([#2992](https://github.com/solana-foundation/solana-developer-platform/pull/2992)) ([bd68807](https://github.com/solana-foundation/solana-developer-platform/commit/bd688079328e104c2904d170b0b370efbb8cbfb6))
* **api:** keep projects a dashboard concept and serve availability from integrations ([#3045](https://github.com/solana-foundation/solana-developer-platform/pull/3045)) ([9e56851](https://github.com/solana-foundation/solana-developer-platform/commit/9e56851cf8d4ada496437191795fe966962542e6))
* **earn:** show every vault's details in one shared view ([#3038](https://github.com/solana-foundation/solana-developer-platform/pull/3038)) ([38fd68a](https://github.com/solana-foundation/solana-developer-platform/commit/38fd68a3322f79edf4da827be7eb9bba1b3374c2))
* **earn:** add dormant partner deposit limits ([#3037](https://github.com/solana-foundation/solana-developer-platform/pull/3037)) ([f7943b2](https://github.com/solana-foundation/solana-developer-platform/commit/f7943b21865e33c23e668b2e89797a2307121696))
* **earn:** gate production deposits by declared jurisdiction ([#3034](https://github.com/solana-foundation/solana-developer-platform/pull/3034)) ([1607672](https://github.com/solana-foundation/solana-developer-platform/commit/1607672f223e806858acf9600e2994e4b3d71bd2))
* **earn:** Plume offering info ([#3036](https://github.com/solana-foundation/solana-developer-platform/pull/3036)) ([7e662ec](https://github.com/solana-foundation/solana-developer-platform/commit/7e662ecaf21645ddae575c825e33082b97107c1c))
* move the API to sdp-api.solana.com and sdp-api-devnet.solana.com ([#2995](https://github.com/solana-foundation/solana-developer-platform/pull/2995)) ([e32ea7d](https://github.com/solana-foundation/solana-developer-platform/commit/e32ea7df86706c650ef8fe62b9db3119e19cd9eb))
* **docs:** fold API reference fields and tab response statuses ([#3011](https://github.com/solana-foundation/solana-developer-platform/pull/3011)) ([7780f86](https://github.com/solana-foundation/solana-developer-platform/commit/7780f8688703461c5a26a19e48f5ff59f24e8dfb))
* **earn:** unify provider controls, metadata and RWA settlement ([#2988](https://github.com/solana-foundation/solana-developer-platform/pull/2988)) ([e50e358](https://github.com/solana-foundation/solana-developer-platform/commit/e50e35802f6316356ad1b2826115c809cd0d5ce4))
* **earn:** cache and disclose Kamino vault composition ([#3006](https://github.com/solana-foundation/solana-developer-platform/pull/3006)) ([1ba3aa3](https://github.com/solana-foundation/solana-developer-platform/commit/1ba3aa3acab1ae22d7994bbbf1bc19e7a0f22b3b))
* **earn:** drop the per-organization provider gate ([#3003](https://github.com/solana-foundation/solana-developer-platform/pull/3003)) ([f6c7abe](https://github.com/solana-foundation/solana-developer-platform/commit/f6c7abe4dc9c90bf8a23cc41845780f08aa1d8e5))
* **safe-proxy:** add the Safe Proxy app that forwards allowed provider requests ([#2942](https://github.com/solana-foundation/solana-developer-platform/pull/2942)) ([1508870](https://github.com/solana-foundation/solana-developer-platform/commit/15088701cbd4a0bfa0b82abf708f1e092f71789d))
* **custody:** decide each provider's host, asset and network from the project's cluster ([#2982](https://github.com/solana-foundation/solana-developer-platform/pull/2982)) ([a1d3df9](https://github.com/solana-foundation/solana-developer-platform/commit/a1d3df98ad46e85e5e4721af661ba5d188c33e9b))
* **earn:** clarify availability states, mirror mainnet on devnet-only ([#2972](https://github.com/solana-foundation/solana-developer-platform/pull/2972)) ([c347e59](https://github.com/solana-foundation/solana-developer-platform/commit/c347e59afdb1fb410d08e2467bb24affddc92a59))
* **earn:** simplify core actions with async operations ([#2904](https://github.com/solana-foundation/solana-developer-platform/pull/2904)) ([6c4b486](https://github.com/solana-foundation/solana-developer-platform/commit/6c4b486989d9848dcaf01ed7a6f2d4f61a6035a6))
* **custody:** observe BYOK provider policies and warn on missing cov… ([#2871](https://github.com/solana-foundation/solana-developer-platform/pull/2871)) ([2a80183](https://github.com/solana-foundation/solana-developer-platform/commit/2a80183a7eae4c1c7051c3078084ae6496fd7068))
* **api:** reset or correct a mainnet access request from a gated back-office workflow ([#2905](https://github.com/solana-foundation/solana-developer-platform/pull/2905)) ([e71cbe9](https://github.com/solana-foundation/solana-developer-platform/commit/e71cbe90ff63c5f6723f9de1d4d4c5fd7b313f72))
* **sandbox:** point links at platform-devnet and api-devnet ([#2916](https://github.com/solana-foundation/solana-developer-platform/pull/2916)) ([b1cabc2](https://github.com/solana-foundation/solana-developer-platform/commit/b1cabc2c582ac2ce84702fc06dfa32bf6f712e7c))
* **earn:** add Veda PRIME mainnet vaults and Surfpool lifecycle tests ([#2914](https://github.com/solana-foundation/solana-developer-platform/pull/2914)) ([098586b](https://github.com/solana-foundation/solana-developer-platform/commit/098586b68821e82431f8c4f07bd4e8ac3c7b796d))

### Bug Fixes

* **earn:** verify settlement and bind redemption recovery approval ([#3288](https://github.com/solana-foundation/solana-developer-platform/pull/3288)) ([39b1276](https://github.com/solana-foundation/solana-developer-platform/commit/39b12765f585ed57fc05149355665955974f0cb6))
* **earn:** show a deposit's funding swap as one row ([#3293](https://github.com/solana-foundation/solana-developer-platform/pull/3293)) ([a836d78](https://github.com/solana-foundation/solana-developer-platform/commit/a836d78b41f2d62166b68ee27ca3fb21d093a039))
* **safe-proxy:** verify Fireblocks transfer assets for the Solana cluster ([#3276](https://github.com/solana-foundation/solana-developer-platform/pull/3276)) ([8cc7513](https://github.com/solana-foundation/solana-developer-platform/commit/8cc751320401700bf5983cdee65e3b55b2cc158c))
* **earn:** hide unavailable deposit swaps and show the quoted rate ([#3252](https://github.com/solana-foundation/solana-developer-platform/pull/3252)) ([a27e090](https://github.com/solana-foundation/solana-developer-platform/commit/a27e090987647b111cb3ff9f9e2a851d3202ac8e))
* **ci:** show the backoffice reason before approval ([#3295](https://github.com/solana-foundation/solana-developer-platform/pull/3295)) ([e00687f](https://github.com/solana-foundation/solana-developer-platform/commit/e00687f41acf7187f3f14ea8c8a063c3b71dd771))
* **payments:** schedule recurring collections after the period they used ([#3275](https://github.com/solana-foundation/solana-developer-platform/pull/3275)) ([9963da6](https://github.com/solana-foundation/solana-developer-platform/commit/9963da669592f84efeeeb9edb1e9dd40a81a5d22))
* **web:** show one balance total everywhere, valued and counted up whole ([#3267](https://github.com/solana-foundation/solana-developer-platform/pull/3267)) ([f45a9b9](https://github.com/solana-foundation/solana-developer-platform/commit/f45a9b9d190d8b1d416ac4999d9044acc489359e))
* **wallets:** allow Fireblocks vaults to reconnect after deactivation ([#3286](https://github.com/solana-foundation/solana-developer-platform/pull/3286)) ([0799da3](https://github.com/solana-foundation/solana-developer-platform/commit/0799da35e93e1769c076681f85c10cefd4a760df))
* **db:** finish the Secret Manager credential migration (PRO-2538) ([#3281](https://github.com/solana-foundation/solana-developer-platform/pull/3281)) ([a26c008](https://github.com/solana-foundation/solana-developer-platform/commit/a26c008d140159937fa626134a7ac1449b6cd9ce))
* **earn:** log vault preflight rejections and return 400 for invoked fee payers ([#3282](https://github.com/solana-foundation/solana-developer-platform/pull/3282)) ([3eac5e8](https://github.com/solana-foundation/solana-developer-platform/commit/3eac5e8837d16637af81722d84b62619d81ed5a6))
* **earn:** scope customer balances to deposit routes ([#3284](https://github.com/solana-foundation/solana-developer-platform/pull/3284)) ([6d7a5c1](https://github.com/solana-foundation/solana-developer-platform/commit/6d7a5c1b1b8bdeba07aab51321b56d7b17bcebc2))
* **safe-proxy:** log startup refusals with their request IDs ([#3241](https://github.com/solana-foundation/solana-developer-platform/pull/3241)) ([1e5813e](https://github.com/solana-foundation/solana-developer-platform/commit/1e5813ebf3d3176d7c3b714b68104a6a5a0680be))
* **earn:** preserve token precision and verify settlement amounts ([#3234](https://github.com/solana-foundation/solana-developer-platform/pull/3234)) ([03810f6](https://github.com/solana-foundation/solana-developer-platform/commit/03810f6a2105a9a1a449a2eafd461d4b4951aed9))
* **web:** one token-amount rule, and Holdings on the list-page design ([#3270](https://github.com/solana-foundation/solana-developer-platform/pull/3270)) ([ae31f90](https://github.com/solana-foundation/solana-developer-platform/commit/ae31f90dea6169f57ad15c0957ced66305d01c3e))
* **earn:** prove expired vault movements absent on every endpoint before failing them ([#3249](https://github.com/solana-foundation/solana-developer-platform/pull/3249)) ([538e3d8](https://github.com/solana-foundation/solana-developer-platform/commit/538e3d8b7330778d0566ddceafe20de4399a65a2))
* **payments:** refuse transfer candidates the token client cannot decode ([#3271](https://github.com/solana-foundation/solana-developer-platform/pull/3271)) ([9d6f9af](https://github.com/solana-foundation/solana-developer-platform/commit/9d6f9af5cc728c937c2ff99bf6b943c7b12ab8f1))
* **custody:** preserve Earn holds on disputed Fireblocks receipts ([#3265](https://github.com/solana-foundation/solana-developer-platform/pull/3265)) ([cddb5a8](https://github.com/solana-foundation/solana-developer-platform/commit/cddb5a84f2fbed8dac70ca0f8d4faf00cabc6680))
* **earn:** subtract verified withdrawal payouts from vault exposure ([#3255](https://github.com/solana-foundation/solana-developer-platform/pull/3255)) ([771f898](https://github.com/solana-foundation/solana-developer-platform/commit/771f898940f1dbd847ec5a00c6d0ba0f4e6496ce))
* **earn:** show net earnings consistently across the dashboard ([#3262](https://github.com/solana-foundation/solana-developer-platform/pull/3262)) ([734d92e](https://github.com/solana-foundation/solana-developer-platform/commit/734d92e21e6196bee9095492c76a8bcdafff3667))
* **web:** fit the QR address on one line and drop the Finalized subtitle ([#3261](https://github.com/solana-foundation/solana-developer-platform/pull/3261)) ([1b44d8e](https://github.com/solana-foundation/solana-developer-platform/commit/1b44d8eaf9a2d257374fdb69d1db1538430f97c7))
* **safe-proxy:** forward Fireblocks transfers only in the shape SDP sends ([#3206](https://github.com/solana-foundation/solana-developer-platform/pull/3206)) ([3641fc5](https://github.com/solana-foundation/solana-developer-platform/commit/3641fc5221a0fd6d1c77d46672a414098c98818d))
* **web:** keep dashboard payment retries on one key and one run name ([#3242](https://github.com/solana-foundation/solana-developer-platform/pull/3242)) ([44b99ec](https://github.com/solana-foundation/solana-developer-platform/commit/44b99ec0dc188a27b1c0a5e2ac54f1f2f7ce0fe3))
* **payments:** pause a recurring payment whose account address changed ([#3245](https://github.com/solana-foundation/solana-developer-platform/pull/3245)) ([26a45e8](https://github.com/solana-foundation/solana-developer-platform/commit/26a45e851fa9b50df80e7e47ae4515d693ddad28))
* **web:** send Sentry events directly on Vercel previews ([#3237](https://github.com/solana-foundation/solana-developer-platform/pull/3237)) ([e6e6052](https://github.com/solana-foundation/solana-developer-platform/commit/e6e60522c8b2d54405600e6b903a8e136940c400))
* **ci:** restrict stage smoke to api-preview ([#3260](https://github.com/solana-foundation/solana-developer-platform/pull/3260)) ([abe97e8](https://github.com/solana-foundation/solana-developer-platform/commit/abe97e87cb90708d6241f588d059541aff51d197))
* **api:** name the payment in admin alert emails ([#3256](https://github.com/solana-foundation/solana-developer-platform/pull/3256)) ([1e8ccb7](https://github.com/solana-foundation/solana-developer-platform/commit/1e8ccb7707b1dd6712123c2c940feffed0ecd8a9))
* **web:** drop engineering terms from two dashboard strings ([#3257](https://github.com/solana-foundation/solana-developer-platform/pull/3257)) ([36b652e](https://github.com/solana-foundation/solana-developer-platform/commit/36b652ee9da07e253df51d235d3f2d63d9ba0362))
* **earn:** prevent deadlocks during concurrent composition refreshes ([#3258](https://github.com/solana-foundation/solana-developer-platform/pull/3258)) ([1ea829b](https://github.com/solana-foundation/solana-developer-platform/commit/1ea829b3149bd1919c1b47e18fa192d123845a06))
* **ops:** limit the organization-control run summary to its outcome ([#3243](https://github.com/solana-foundation/solana-developer-platform/pull/3243)) ([81496a5](https://github.com/solana-foundation/solana-developer-platform/commit/81496a590374fe28485da8dd4ac417132d3d3c32))
* **ci:** run stage checks against api-preview until the new host resolves ([#3251](https://github.com/solana-foundation/solana-developer-platform/pull/3251)) ([f0533fb](https://github.com/solana-foundation/solana-developer-platform/commit/f0533fba60c7c726ef5ab36be98f934c6009e53d))
* **dashboard:** keep the Overview balance current while the page stays open ([#3225](https://github.com/solana-foundation/solana-developer-platform/pull/3225)) ([ae643cf](https://github.com/solana-foundation/solana-developer-platform/commit/ae643cf0cf58f4e3a77f956b0eaefc0d3d5ef801))
* **web:** use the new preview and stage API hosts in deployment checks ([#3240](https://github.com/solana-foundation/solana-developer-platform/pull/3240)) ([42c7042](https://github.com/solana-foundation/solana-developer-platform/commit/42c70429a78461e26a83ac7f0911e34d9375dd93))
* **safe-proxy:** retry Google key loading without exiting on startup ([#3239](https://github.com/solana-foundation/solana-developer-platform/pull/3239)) ([8db54f0](https://github.com/solana-foundation/solana-developer-platform/commit/8db54f05076653d1fb043c50a25fdb72d6a66722))
* **earn:** show precise balances and refresh earnings sooner ([#3233](https://github.com/solana-foundation/solana-developer-platform/pull/3233)) ([d0b094d](https://github.com/solana-foundation/solana-developer-platform/commit/d0b094d371fb9ee9669045d1b3b583e70d434107))
* **web:** send docs and Sentry requests to other origins without request headers ([#3219](https://github.com/solana-foundation/solana-developer-platform/pull/3219)) ([71f6b52](https://github.com/solana-foundation/solana-developer-platform/commit/71f6b52e14d779c307db52de53aad2da0330f150))
* **web:** style the global error page like the dashboard's ([#3232](https://github.com/solana-foundation/solana-developer-platform/pull/3232)) ([acda77a](https://github.com/solana-foundation/solana-developer-platform/commit/acda77acdccb8d7ead4986bedabd8c37cb3a04a7))
* **earn:** strategy figures never move back to an older provider read ([#3218](https://github.com/solana-foundation/solana-developer-platform/pull/3218)) ([610d209](https://github.com/solana-foundation/solana-developer-platform/commit/610d20980f87d282d6d6e48e50c6ab1a63eb3649))
* **earn:** block deposits into frozen WisdomTree fund accounts ([#3224](https://github.com/solana-foundation/solana-developer-platform/pull/3224)) ([dec2993](https://github.com/solana-foundation/solana-developer-platform/commit/dec2993f533ab914bd2c74e4ae9902e317f9b785))
* **earn:** match deposit and withdrawal checks to vault rules ([#3226](https://github.com/solana-foundation/solana-developer-platform/pull/3226)) ([610b932](https://github.com/solana-foundation/solana-developer-platform/commit/610b9325b00622c34fa79968325f6591f12d1003))
* **web:** space the wallet policy callout and add address QR buttons ([#3220](https://github.com/solana-foundation/solana-developer-platform/pull/3220)) ([4d0eb6d](https://github.com/solana-foundation/solana-developer-platform/commit/4d0eb6d788df1479b02b80e161d070b35d434624))
* **web:** count Earn deposits in the Overview's total balance ([#3227](https://github.com/solana-foundation/solana-developer-platform/pull/3227)) ([36ec110](https://github.com/solana-foundation/solana-developer-platform/commit/36ec110795a67e0ab42eeb0bff66b0acf272ca34))
* **earn:** compress oversized sponsored Kamino deposits ([#3222](https://github.com/solana-foundation/solana-developer-platform/pull/3222)) ([af8a342](https://github.com/solana-foundation/solana-developer-platform/commit/af8a3420a1983faa89775f94a8489f74d6545ff4))
* **ci:** allow the shipped 0276 pair and await Embed's options ([#3221](https://github.com/solana-foundation/solana-developer-platform/pull/3221)) ([4993262](https://github.com/solana-foundation/solana-developer-platform/commit/499326289575f020e4b9b9e77e686ffd6d46aee8))
* **earn:** remove the Sandbox notice from deposits ([#3217](https://github.com/solana-foundation/solana-developer-platform/pull/3217)) ([096b300](https://github.com/solana-foundation/solana-developer-platform/commit/096b300c0c7e8ae9cba2a9ed7cb09a53a351c505))
* **payments:** enforce link expiry and preserve collection retries ([#3215](https://github.com/solana-foundation/solana-developer-platform/pull/3215)) ([d71af7d](https://github.com/solana-foundation/solana-developer-platform/commit/d71af7d33339e12c1eaea00489afa0aead7900bc))
* **timestamps:** normalize payments and earn reads ([#3199](https://github.com/solana-foundation/solana-developer-platform/pull/3199)) ([9dd493f](https://github.com/solana-foundation/solana-developer-platform/commit/9dd493f86b1dc395db5957f9fe128b5d3480e6e0))
* **earn:** catalogue sync retries a provider whose catalogue could not be read ([#3202](https://github.com/solana-foundation/solana-developer-platform/pull/3202)) ([ed42b06](https://github.com/solana-foundation/solana-developer-platform/commit/ed42b06c65482adea1b739b78cc2f367cce12dbe))
* **earn:** pick Plume's default redemption vault among Plume-chain entries ([#3201](https://github.com/solana-foundation/solana-developer-platform/pull/3201)) ([3486568](https://github.com/solana-foundation/solana-developer-platform/commit/34865680f5adb74d07e487bd02085009a3f2c68d))
* **timestamps:** paginate activity by UTC instant ([#3196](https://github.com/solana-foundation/solana-developer-platform/pull/3196)) ([072ce87](https://github.com/solana-foundation/solana-developer-platform/commit/072ce870ef9da693c6a7f9735ab52563bbf06ffa))
* **timestamps:** standardize retention and cron on UTC ([#3195](https://github.com/solana-foundation/solana-developer-platform/pull/3195)) ([fe12258](https://github.com/solana-foundation/solana-developer-platform/commit/fe122585d7fd2b670c593dcebc41d4aa1bef9f84))
* **timestamps:** normalize money worker recovery clocks ([#3192](https://github.com/solana-foundation/solana-developer-platform/pull/3192)) ([9e23985](https://github.com/solana-foundation/solana-developer-platform/commit/9e23985105d03a52766e55ec663f4068844672fc))
* **payments:** stop paging for transfers still settling ([#3194](https://github.com/solana-foundation/solana-developer-platform/pull/3194)) ([48717fa](https://github.com/solana-foundation/solana-developer-platform/commit/48717fa42905ab9fb60c38f07b835b514ee0a2b8))
* **payments:** reconcile payment requests by UTC instants ([#3191](https://github.com/solana-foundation/solana-developer-platform/pull/3191)) ([6bcae43](https://github.com/solana-foundation/solana-developer-platform/commit/6bcae4335abfedfa583cabf80e38d3d0f6afa92b))
* **payments:** normalize subscription authority timestamps ([#3190](https://github.com/solana-foundation/solana-developer-platform/pull/3190)) ([9dcd2fd](https://github.com/solana-foundation/solana-developer-platform/commit/9dcd2fdf054d5d809f450593f622f7c67e755074))
* **payments:** compare recurring payment timestamps as instants ([#3188](https://github.com/solana-foundation/solana-developer-platform/pull/3188)) ([42d743d](https://github.com/solana-foundation/solana-developer-platform/commit/42d743de69e4f1e6e83bcd36eb9e432efa327de5))
* **earn:** normalize recovery health timestamps ([#3187](https://github.com/solana-foundation/solana-developer-platform/pull/3187)) ([0f23b1b](https://github.com/solana-foundation/solana-developer-platform/commit/0f23b1bdda926e40d09a374eae6a73b35e9812e6))
* **timestamps:** use UTC instants in the DvP sweep ([#3185](https://github.com/solana-foundation/solana-developer-platform/pull/3185)) ([be5d037](https://github.com/solana-foundation/solana-developer-platform/commit/be5d037eaeaac741a79ee1edc3e7db832c5dff8e))
* **timestamps:** read legacy worker timestamps as UTC ([#3181](https://github.com/solana-foundation/solana-developer-platform/pull/3181)) ([d4ad50c](https://github.com/solana-foundation/solana-developer-platform/commit/d4ad50cf76c904736acd2798615cd93101635aa6))
* **organizations:** restore Clerk membership only after a lost account; reopen by id ([#3182](https://github.com/solana-foundation/solana-developer-platform/pull/3182)) ([bee8048](https://github.com/solana-foundation/solana-developer-platform/commit/bee80485f8cdb8a07ac5fc2f50da2894302b584c))
* **timestamps:** standardize expiry deadlines across SDP ([#3178](https://github.com/solana-foundation/solana-developer-platform/pull/3178)) ([3f10679](https://github.com/solana-foundation/solana-developer-platform/commit/3f106794630eb1f48388c210a719c24c3a3573d2))
* **organizations:** recover a creator locked out by lost Clerk deletions ([#3177](https://github.com/solana-foundation/solana-developer-platform/pull/3177)) ([61b015b](https://github.com/solana-foundation/solana-developer-platform/commit/61b015b1b6fadb9d57bc756bf545d005077c7aae))
* standardize SDP timestamp handling ([#3166](https://github.com/solana-foundation/solana-developer-platform/pull/3166)) ([028abb7](https://github.com/solana-foundation/solana-developer-platform/commit/028abb72657cef4c17706627bfa3a487411f60cb))
* **custody:** require a credential fingerprint on live BYOK credentials ([#3118](https://github.com/solana-foundation/solana-developer-platform/pull/3118)) ([43667db](https://github.com/solana-foundation/solana-developer-platform/commit/43667dbeb4b2e6e5a7a20ebfebc1bfd1f710f4c3))
* **api:** record API key timestamps as ISO 8601 ([#3140](https://github.com/solana-foundation/solana-developer-platform/pull/3140)) ([37ad6b6](https://github.com/solana-foundation/solana-developer-platform/commit/37ad6b6b09cc0a28e1d9ade76cd0b8e84b015a9f))
* **web:** Back returns to the tab you left ([#3151](https://github.com/solana-foundation/solana-developer-platform/pull/3151)) ([a1c446c](https://github.com/solana-foundation/solana-developer-platform/commit/a1c446c557960754d5f8260189acc8f996be2e9e))
* **earn:** fit sponsored Veda queue requests in one transaction (PRO-2758) ([#3167](https://github.com/solana-foundation/solana-developer-platform/pull/3167)) ([ac13e85](https://github.com/solana-foundation/solana-developer-platform/commit/ac13e8518a0b0e3e8b042cc2686031d9a8e00eb3))
* **web:** send frame-ancestors 'none' on every route ([#3170](https://github.com/solana-foundation/solana-developer-platform/pull/3170)) ([185b840](https://github.com/solana-foundation/solana-developer-platform/commit/185b84019bdacac987bdfd9760741c9d68372ede))
* **earn:** enable atomic stablecoin funding for deposits ([#3168](https://github.com/solana-foundation/solana-developer-platform/pull/3168)) ([c3ab21f](https://github.com/solana-foundation/solana-developer-platform/commit/c3ab21f4abba89cf47a1c1125df441ab0acb5b01))
* **earn:** refuse US deposits into Veda PRIME vaults ([#3169](https://github.com/solana-foundation/solana-developer-platform/pull/3169)) ([a674043](https://github.com/solana-foundation/solana-developer-platform/commit/a6740430dadd3b68a796edcdfee076c680181106))
* **web:** name Earn receipt tokens and value them in the deposit token ([#3132](https://github.com/solana-foundation/solana-developer-platform/pull/3132)) ([45e541f](https://github.com/solana-foundation/solana-developer-platform/commit/45e541ffa8597a50140ecc52c18e0aae59d60cb2))
* **earn:** use saved Kamino website vault titles ([#3160](https://github.com/solana-foundation/solana-developer-platform/pull/3160)) ([5626700](https://github.com/solana-foundation/solana-developer-platform/commit/5626700925973ab9cce38cb1993fe0937815a9c0))
* **earn:** enforce $10M mainnet deposit TVL floor ([#3145](https://github.com/solana-foundation/solana-developer-platform/pull/3145)) ([adbaa59](https://github.com/solana-foundation/solana-developer-platform/commit/adbaa59c0b54a56b26f33f152b7f73f83860d959))
* **safe-proxy:** retry Google key fetch on startup ([#3161](https://github.com/solana-foundation/solana-developer-platform/pull/3161)) ([ca27a69](https://github.com/solana-foundation/solana-developer-platform/commit/ca27a69e7b8da7d35a3310c32b9cc25903689e78))
* **earn:** require live WisdomTree wallet credentials before deposits ([#3124](https://github.com/solana-foundation/solana-developer-platform/pull/3124)) ([fd659da](https://github.com/solana-foundation/solana-developer-platform/commit/fd659da92917a990d468330efeaa805e829c32e9))
* **earn:** bring the Customers tab to the design ([#3135](https://github.com/solana-foundation/solana-developer-platform/pull/3135)) ([0b84fe1](https://github.com/solana-foundation/solana-developer-platform/commit/0b84fe1fb2e553da02e062e9e26b2e3f2b26df4a))
* **earn:** wait on earned to date while SDP moves a deposit ([#3125](https://github.com/solana-foundation/solana-developer-platform/pull/3125)) ([b08b8f4](https://github.com/solana-foundation/solana-developer-platform/commit/b08b8f4806b4d295241cf75e8b2d08681f3d8b01))
* **ci:** allow the three shipped 0259 migrations ([#3126](https://github.com/solana-foundation/solana-developer-platform/pull/3126)) ([1a03c0d](https://github.com/solana-foundation/solana-developer-platform/commit/1a03c0dee50a7e06453ae8c6e14f7049d916dd90))
* **custody:** retire every stored secret when an organization is deleted ([#3086](https://github.com/solana-foundation/solana-developer-platform/pull/3086)) ([257f4dc](https://github.com/solana-foundation/solana-developer-platform/commit/257f4dc11144662ee42140e179fc047950b46a93))
* **earn:** remove Steakhouse High Yield USDC from shelf ([#3107](https://github.com/solana-foundation/solana-developer-platform/pull/3107)) ([818b076](https://github.com/solana-foundation/solana-developer-platform/commit/818b0763d64080ac4420a164262cdbe563d219e8))
* **api:** renumber the Earn withdrawal-request index migration to 0258 ([#3110](https://github.com/solana-foundation/solana-developer-platform/pull/3110)) ([e62881a](https://github.com/solana-foundation/solana-developer-platform/commit/e62881a8cfa2bbf01ef854b46fd93864a45a65d4))
* **custody:** count absent Fireblocks RAW and program-call rules as blocked ([#3088](https://github.com/solana-foundation/solana-developer-platform/pull/3088)) ([68b8e26](https://github.com/solana-foundation/solana-developer-platform/commit/68b8e26177bb6be76f871e910c986b8bcaa3be9e))
* **deps:** clear open Dependabot and CodeQL alerts ([#3105](https://github.com/solana-foundation/solana-developer-platform/pull/3105)) ([65277a0](https://github.com/solana-foundation/solana-developer-platform/commit/65277a000584c246ccf8baaddf14f464a6268ac6))
* **web:** mark unknown mints and trim dashboard filler ([#3070](https://github.com/solana-foundation/solana-developer-platform/pull/3070)) ([604f71b](https://github.com/solana-foundation/solana-developer-platform/commit/604f71bb1ce4899e6b89e26527218ad70b70f58e))
* **wallets:** say that rotation leaves the old credential working at the provider ([#3072](https://github.com/solana-foundation/solana-developer-platform/pull/3072)) ([ef6a5c2](https://github.com/solana-foundation/solana-developer-platform/commit/ef6a5c28a6869de0430b1cd62ecadf2ecdb1af44))
* **custody:** judge Fireblocks RAW and program-call policy rules ([#3074](https://github.com/solana-foundation/solana-developer-platform/pull/3074)) ([0cc323a](https://github.com/solana-foundation/solana-developer-platform/commit/0cc323acc7a7dd7f8a6af31efb2aadeeb5b8ec35))
* **payments:** read and send SPL tokens only through the owner's ATA ([#3071](https://github.com/solana-foundation/solana-developer-platform/pull/3071)) ([04a6a24](https://github.com/solana-foundation/solana-developer-platform/commit/04a6a2406e4362faa297f0765ac691894e45f9d7))
* **web:** link sandbox directly to mainnet sign-up ([#3063](https://github.com/solana-foundation/solana-developer-platform/pull/3063)) ([9642f43](https://github.com/solana-foundation/solana-developer-platform/commit/9642f43dbcf664266bf9679e83042c2606ca7ec7))
* **earn:** keep prepared operation queries stable across migrations ([#3067](https://github.com/solana-foundation/solana-developer-platform/pull/3067)) ([d124965](https://github.com/solana-foundation/solana-developer-platform/commit/d124965fc142cb38d4f9a470f532b2548e064ac0))
* **api:** list only shelf Earn providers in GET /v1/integrations ([#3054](https://github.com/solana-foundation/solana-developer-platform/pull/3054)) ([2c43ac2](https://github.com/solana-foundation/solana-developer-platform/commit/2c43ac2b61fd425b9dd2b9b1c4fff2bfd75db146))
* **earn:** harden atomic swap-funded deposits ([#3057](https://github.com/solana-foundation/solana-developer-platform/pull/3057)) ([d509a4b](https://github.com/solana-foundation/solana-developer-platform/commit/d509a4bbda8e3c7945bcee0a812947f41c51b97e))
* **earn:** align examples with the current API ([#3055](https://github.com/solana-foundation/solana-developer-platform/pull/3055)) ([b770b27](https://github.com/solana-foundation/solana-developer-platform/commit/b770b2760ace6c0bcfce58f283cdd1287822fea7))
* **web:** mark only the current page in the dashboard sidebar ([#3052](https://github.com/solana-foundation/solana-developer-platform/pull/3052)) ([b6b13b8](https://github.com/solana-foundation/solana-developer-platform/commit/b6b13b86dbb12e848e228aa2de3420b18ae0452a))
* **earn:** make the Earn docs and API reference match the live API ([#3035](https://github.com/solana-foundation/solana-developer-platform/pull/3035)) ([556289d](https://github.com/solana-foundation/solana-developer-platform/commit/556289d3fea1fb981a8311cba8e03ba566a79173))
* **custody:** address PR #3004 review nits ([#3030](https://github.com/solana-foundation/solana-developer-platform/pull/3030)) ([1f0b856](https://github.com/solana-foundation/solana-developer-platform/commit/1f0b856e22852c9afc3b447bc9c6200a652f5244))
* **earn:** link WisdomTree's public Connect terms and cite sources ([#3033](https://github.com/solana-foundation/solana-developer-platform/pull/3033)) ([63ebffb](https://github.com/solana-foundation/solana-developer-platform/commit/63ebffba50e314de618cfbaa142a913f04264d93))
* remove fabricated verification plumbing, dead test helpers and t… ([#3032](https://github.com/solana-foundation/solana-developer-platform/pull/3032)) ([f1d6bfb](https://github.com/solana-foundation/solana-developer-platform/commit/f1d6bfb02a0376dcf1d427ae45854b4bf25f20f6))
* **wallets:** offer devnet SOL only on sandbox projects ([#3024](https://github.com/solana-foundation/solana-developer-platform/pull/3024)) ([7d20225](https://github.com/solana-foundation/solana-developer-platform/commit/7d20225c13618da41ae2c563d314dc07650494a7))
* **earn:** explain InvalidAccountForFee as an unpayable network fee ([#3010](https://github.com/solana-foundation/solana-developer-platform/pull/3010)) ([27ab850](https://github.com/solana-foundation/solana-developer-platform/commit/27ab8505f332a1d91f5ce7ce5d78850ce4047708))
* **earn:** scope discovery to the project's cluster ([#3008](https://github.com/solana-foundation/solana-developer-platform/pull/3008)) ([9e5e1a5](https://github.com/solana-foundation/solana-developer-platform/commit/9e5e1a5ef4bc03cd6fce155f8579a82a24fb911b))
* **earn:** stop retrying deterministic sponsor refusals ([#3000](https://github.com/solana-foundation/solana-developer-platform/pull/3000)) ([2adabe3](https://github.com/solana-foundation/solana-developer-platform/commit/2adabe3c4145b63da57fb4636f5d5500be376e53))
* **earn:** list only the curated shelf in discovery ([#3001](https://github.com/solana-foundation/solana-developer-platform/pull/3001)) ([2c8fe66](https://github.com/solana-foundation/solana-developer-platform/commit/2c8fe668d16da0140bf49eb9c51f60411fd6ff10))
* **docs:** serve agent discovery files with the deployment's URLs ([#2997](https://github.com/solana-foundation/solana-developer-platform/pull/2997)) ([707168a](https://github.com/solana-foundation/solana-developer-platform/commit/707168a56cc2396353fa19b4e438c468f03ea526))
* **web:** wait for Clerk's organization lists before offering to create one ([#2998](https://github.com/solana-foundation/solana-developer-platform/pull/2998)) ([c242fee](https://github.com/solana-foundation/solana-developer-platform/commit/c242fee9ecb69d3fb8aa5ec3cafe74762cae2aca))
* **earn:** key async withdrawal retries on the typed amount, not drif… ([#2924](https://github.com/solana-foundation/solana-developer-platform/pull/2924)) ([fbb7b5f](https://github.com/solana-foundation/solana-developer-platform/commit/fbb7b5f2192680d8da006b0b78097fe7875f056a))
* **earn:** pin withdrawal idempotency to the typed quantity; add the … ([#2909](https://github.com/solana-foundation/solana-developer-platform/pull/2909)) ([78fd615](https://github.com/solana-foundation/solana-developer-platform/commit/78fd6153e19da52f4f706ffd872c30924a3eddcb))

### Reverts

* **payments:** defer payment transfer observation migrations ([#3297](https://github.com/solana-foundation/solana-developer-platform/pull/3297)) ([7352829](https://github.com/solana-foundation/solana-developer-platform/commit/73528292de3ee49d216f39360a55e06e8a9a9037))
* custody wallets carry their own scope (#3076) ([#3092](https://github.com/solana-foundation/solana-developer-platform/pull/3092)) ([33857ac](https://github.com/solana-foundation/solana-developer-platform/commit/33857ac27e8a8c617c122ffacc8eba68f6d7db5b))

### Performance Improvements

* **custody:** skip Safe Proxy version listings for settled credentials ([#3254](https://github.com/solana-foundation/solana-developer-platform/pull/3254)) ([3353ef7](https://github.com/solana-foundation/solana-developer-platform/commit/3353ef75d640804eae849fa6c93ce2777139c6e1))
* **earn:** reduce execution and observation latency ([#2973](https://github.com/solana-foundation/solana-developer-platform/pull/2973)) ([b05ae55](https://github.com/solana-foundation/solana-developer-platform/commit/b05ae558b978614b43e661eb3c3aed05e82791d6))

### Documentation

* **api:** tighten endpoint descriptions and clarify Earn guides ([#3268](https://github.com/solana-foundation/solana-developer-platform/pull/3268)) ([d59ca6b](https://github.com/solana-foundation/solana-developer-platform/commit/d59ca6b59d120805e3dab7582737d25607ffedc7))
* **earn:** document and test deposit and audit controls ([#3223](https://github.com/solana-foundation/solana-developer-platform/pull/3223)) ([33f9104](https://github.com/solana-foundation/solana-developer-platform/commit/33f91042d13a93bcc98ba478796c3365f0716d08))
* **standards:** compare stored timestamps as instants, not text ([#3193](https://github.com/solana-foundation/solana-developer-platform/pull/3193)) ([8866df1](https://github.com/solana-foundation/solana-developer-platform/commit/8866df10f21e2d21e943796689155c94fee3bef9))
* **standards:** name lifecycle stages, in-flight movers and provider outcomes ([#3122](https://github.com/solana-foundation/solana-developer-platform/pull/3122)) ([c9f70ec](https://github.com/solana-foundation/solana-developer-platform/commit/c9f70eca29ec6996bcc31c177f26159233e15b6f))
* **earn:** qualify refusal preservation during custody recovery ([#3163](https://github.com/solana-foundation/solana-developer-platform/pull/3163)) ([e21999c](https://github.com/solana-foundation/solana-developer-platform/commit/e21999c1603fd1742ccc43170a40c7dd7117e8bc))
* **earn:** name only surfaced strategies in guides and API text ([#3053](https://github.com/solana-foundation/solana-developer-platform/pull/3053)) ([c551b84](https://github.com/solana-foundation/solana-developer-platform/commit/c551b840bf7cf74dd0d1a2241bc6d6f821ba7d29))
* **adr:** a preview revoke can leave positions open ([#3062](https://github.com/solana-foundation/solana-developer-platform/pull/3062)) ([65729cc](https://github.com/solana-foundation/solana-developer-platform/commit/65729cc4feba38dd6cfee24c52827bdd34e8632a))
* list the Read next pages under Developing with SDP in the sidebar ([#3046](https://github.com/solana-foundation/solana-developer-platform/pull/3046)) ([641b9d2](https://github.com/solana-foundation/solana-developer-platform/commit/641b9d25a9e15e3404856edd28c8c5d10ae8e78d))
* **api:** drop the dashboard project header from the API contract ([#3012](https://github.com/solana-foundation/solana-developer-platform/pull/3012)) ([623dc27](https://github.com/solana-foundation/solana-developer-platform/commit/623dc2770b7d2f6c5af9fc1cd878ac51fbdca05f))
* **earn:** rewrite the Earn docs in plain language ([#2999](https://github.com/solana-foundation/solana-developer-platform/pull/2999)) ([5deadbd](https://github.com/solana-foundation/solana-developer-platform/commit/5deadbdc679e4b8262a4282821fe598944de125c))
* **ops:** stage signs in on the SDP Stage Clerk application ([#2902](https://github.com/solana-foundation/solana-developer-platform/pull/2902)) ([6315f3a](https://github.com/solana-foundation/solana-developer-platform/commit/6315f3aac721cb5fab8224c9ea4ab3ef261bb362))
* **custody:** state the Fireblocks workspace type per project and pin allowed callers exactly ([#2987](https://github.com/solana-foundation/solana-developer-platform/pull/2987)) ([bd27a7b](https://github.com/solana-foundation/solana-developer-platform/commit/bd27a7be03c75a85580478feeb36a5964413c1f3))
* **earn:** fix stale /v1/earn/programs route in data-flow table ([#2915](https://github.com/solana-foundation/solana-developer-platform/pull/2915)) ([b212e42](https://github.com/solana-foundation/solana-developer-platform/commit/b212e42dd99a636edb8ecedf07dea7c928e1763e))

### Refactors

* remove Helius Rings and Private Channels ([#3302](https://github.com/solana-foundation/solana-developer-platform/pull/3302)) ([36de89c](https://github.com/solana-foundation/solana-developer-platform/commit/36de89c2f4cfb0a8dbbb7ef825764a68ac2adc82))
* **solana:** size transactions with Kit's version-aware checks ([#3235](https://github.com/solana-foundation/solana-developer-platform/pull/3235)) ([ec0af08](https://github.com/solana-foundation/solana-developer-platform/commit/ec0af086a0e408ffa8f61ed89f43ad314593f178))
* **solana:** build every transaction message in one place ([#3229](https://github.com/solana-foundation/solana-developer-platform/pull/3229)) ([34f4f20](https://github.com/solana-foundation/solana-developer-platform/commit/34f4f20d14b1c0de393dad28cc7240b1e543e54b))
* **custody:** Secret Manager is the only credential store ([#3214](https://github.com/solana-foundation/solana-developer-platform/pull/3214)) ([e2da606](https://github.com/solana-foundation/solana-developer-platform/commit/e2da6066ee09943f9a7346dfadee923567a159bb))
* **api-keys:** accept only sf_ keys and one per-key rate limit ([#3144](https://github.com/solana-foundation/solana-developer-platform/pull/3144)) ([6ca0eae](https://github.com/solana-foundation/solana-developer-platform/commit/6ca0eaec1d01584391ca75c68e23fef732b3f078))
* **safe-proxy:** give the provider forwarder its own router (#3137) ([#3141](https://github.com/solana-foundation/solana-developer-platform/pull/3141)) ([a3c566f](https://github.com/solana-foundation/solana-developer-platform/commit/a3c566f9843ddc3a76d4ae789eda08cf9aac7ab8))
* **custody:** provider reads take a sender, and rows record the provider account ([#3117](https://github.com/solana-foundation/solana-developer-platform/pull/3117)) ([0acfece](https://github.com/solana-foundation/solana-developer-platform/commit/0acfece26c9c445641c802d38b42d402de564eb8))
* **issuance:** asset profiles are always on; the flag is removed ([#3148](https://github.com/solana-foundation/solana-developer-platform/pull/3148)) ([cd9f164](https://github.com/solana-foundation/solana-developer-platform/commit/cd9f164116db9971f6ece9b2ef32e45b802ecb62))
* **web:** module gates live in sdp-api, release channels and Clerk ([#3112](https://github.com/solana-foundation/solana-developer-platform/pull/3112)) ([82be1bb](https://github.com/solana-foundation/solana-developer-platform/commit/82be1bbc1efb27516737283293badf8f598f7ce3))
* **earn:** drop leftover Treasury and core names ([#3108](https://github.com/solana-foundation/solana-developer-platform/pull/3108)) ([a253e95](https://github.com/solana-foundation/solana-developer-platform/commit/a253e95a60fb16c965ecdbda7a4b37e8fd5e99ce))
* **custody:** move the proposer onto the provider definition hooks ([#3083](https://github.com/solana-foundation/solana-developer-platform/pull/3083)) ([cdc7c66](https://github.com/solana-foundation/solana-developer-platform/commit/cdc7c664d5c4ce7ab4daf938e13c7c3144f10445))
* **payments:** create a transfer custody proposal with it and drop the rollout bridge ([#3081](https://github.com/solana-foundation/solana-developer-platform/pull/3081)) ([749ecb6](https://github.com/solana-foundation/solana-developer-platform/commit/749ecb60dca18d8fba5de9cfdc3dbddf87405ba6))
* **custody:** remove the signing service and create every wallet through sdp-custody ([#3080](https://github.com/solana-foundation/solana-developer-platform/pull/3080)) ([7587721](https://github.com/solana-foundation/solana-developer-platform/commit/75877211b2ab9a1b840f6a4c75dfde808422cf13))
* **payments:** read subscription tables with explicit columns ([#3109](https://github.com/solana-foundation/solana-developer-platform/pull/3109)) ([5bedf0b](https://github.com/solana-foundation/solana-developer-platform/commit/5bedf0ba46bd77d829268dfaf0a739e69d165518))
* **custody:** remove custody config types ([#3079](https://github.com/solana-foundation/solana-developer-platform/pull/3079)) ([558b83b](https://github.com/solana-foundation/solana-developer-platform/commit/558b83b15090113d0f70d38268e1d1e89f2cd354))
* **custody:** drop custody configs ([#3078](https://github.com/solana-foundation/solana-developer-platform/pull/3078)) ([8be1167](https://github.com/solana-foundation/solana-developer-platform/commit/8be116781aaa3d0f12cbc326de9a5d4e8f2bda49))
* **custody:** Managed custody without custody configs ([#3077](https://github.com/solana-foundation/solana-developer-platform/pull/3077)) ([3caf22e](https://github.com/solana-foundation/solana-developer-platform/commit/3caf22ec5eb00f18cecabc7f4af2740025716b1b))
* **custody:** custody wallets carry their own scope (re-land #3076) ([#3093](https://github.com/solana-foundation/solana-developer-platform/pull/3093)) ([abcffd4](https://github.com/solana-foundation/solana-developer-platform/commit/abcffd406cf518306390d8ba1307fdcbc9a6ceee))
* **payments:** owner check on recurring sources; one ATA derivation per observed account ([#3075](https://github.com/solana-foundation/solana-developer-platform/pull/3075)) ([8c308f8](https://github.com/solana-foundation/solana-developer-platform/commit/8c308f81b9b7b5b82e5863d90759ef63ab63f9ad))
* **custody:** custody wallets carry their own scope ([#3076](https://github.com/solana-foundation/solana-developer-platform/pull/3076)) ([b362043](https://github.com/solana-foundation/solana-developer-platform/commit/b362043c64c78f1f8930c820c1915070f75ad6cd))
* **custody:** create every hosted Managed provider's config with its first wallet ([#3068](https://github.com/solana-foundation/solana-developer-platform/pull/3068)) ([1b97bf7](https://github.com/solana-foundation/solana-developer-platform/commit/1b97bf713b60c1c03020822128c07af15880b511))
* **custody:** keep only live fields in managed custody configs ([#3065](https://github.com/solana-foundation/solana-developer-platform/pull/3065)) ([bfaf993](https://github.com/solana-foundation/solana-developer-platform/commit/bfaf993caf5a23db2a1be4b31f419d9ca821ed2e))
* **custody:** build every custody client through one custodyClient ([#3060](https://github.com/solana-foundation/solana-developer-platform/pull/3060)) ([25b5e70](https://github.com/solana-foundation/solana-developer-platform/commit/25b5e70f38715e15b782226226dad48e611396e5))
* **earn:** read withdrawal routes through one helper ([#3049](https://github.com/solana-foundation/solana-developer-platform/pull/3049)) ([ef2ef55](https://github.com/solana-foundation/solana-developer-platform/commit/ef2ef55059cde2f539334f246899beb679e7ff7e))
* **custody:** name how a wallet transfers or signs ([#3028](https://github.com/solana-foundation/solana-developer-platform/pull/3028)) ([d101c50](https://github.com/solana-foundation/solana-developer-platform/commit/d101c50aa6271318763b849932f4b6765b5da220))
* **custody:** share the custody waist's repeated checks ([#3027](https://github.com/solana-foundation/solana-developer-platform/pull/3027)) ([937c749](https://github.com/solana-foundation/solana-developer-platform/commit/937c749b88f0476f8b0faf1ae89f6fc4ff51f499))
* **custody:** build provider wallet and vault requests in the definitions ([#3026](https://github.com/solana-foundation/solana-developer-platform/pull/3026)) ([81107a4](https://github.com/solana-foundation/solana-developer-platform/commit/81107a462ba10c662367fffeb0fca20b447fb93f))
* **custody:** pause Anchorage custody support and merge the two signing ports ([#2990](https://github.com/solana-foundation/solana-developer-platform/pull/2990)) ([018265f](https://github.com/solana-foundation/solana-developer-platform/commit/018265f67c5e5c05b0736be07ff0ac510a23eb84))
* **earn:** replay preparations through the shared record replay step ([#3048](https://github.com/solana-foundation/solana-developer-platform/pull/3048)) ([488b31c](https://github.com/solana-foundation/solana-developer-platform/commit/488b31c38e28c3106524dfb1cc858f165cd530a2))
* **earn:** remove discovery and exposure-cap leftovers from the retired preview ([#3044](https://github.com/solana-foundation/solana-developer-platform/pull/3044)) ([cbb4d0e](https://github.com/solana-foundation/solana-developer-platform/commit/cbb4d0e137ed88ffe0403ddbb2796b9ed7e76453))
* **payments:** remove the counterparty field options endpoint ([#3047](https://github.com/solana-foundation/solana-developer-platform/pull/3047)) ([67a0d92](https://github.com/solana-foundation/solana-developer-platform/commit/67a0d9216e3ba8fee35a94cbfbcfcb96b3169bb7))
* **earn:** drop the duplicate credential guard in front of unified auth ([#3043](https://github.com/solana-foundation/solana-developer-platform/pull/3043)) ([341a039](https://github.com/solana-foundation/solana-developer-platform/commit/341a039178e7d1febd30c917454f12a276569c8c))
* **earn:** address PR #3006 review on vault composition ([#3029](https://github.com/solana-foundation/solana-developer-platform/pull/3029)) ([d65efcd](https://github.com/solana-foundation/solana-developer-platform/commit/d65efcd3e0abfec875a61239d300abf0c7248cde))
* **earn:** consolidate curation into one Earn shelf ([#3025](https://github.com/solana-foundation/solana-developer-platform/pull/3025)) ([974e3ca](https://github.com/solana-foundation/solana-developer-platform/commit/974e3caa16cb4e746d0db28fb379ce0969148981))
* **custody:** consolidate Fireblocks sign-only proposals ([#3004](https://github.com/solana-foundation/solana-developer-platform/pull/3004)) ([9a4ee35](https://github.com/solana-foundation/solana-developer-platform/commit/9a4ee35af229a35651caea6ce2334744854210ef))
* **api:** share the Cloud Run identity token code and add caller verification (PRO-2500) ([#2917](https://github.com/solana-foundation/solana-developer-platform/pull/2917)) ([e5b596a](https://github.com/solana-foundation/solana-developer-platform/commit/e5b596a9b5915f8b92a7208d41bd38d3367850ac))
* **custody:** fix each provider's API host in code and drop the base URL settings ([#2981](https://github.com/solana-foundation/solana-developer-platform/pull/2981)) ([05313c3](https://github.com/solana-foundation/solana-developer-platform/commit/05313c3f9b8f63de37d86b7ba7b88ddb97d9f9a5))
* call the platform directly for hashing and randomness ([#2979](https://github.com/solana-foundation/solana-developer-platform/pull/2979)) ([e729270](https://github.com/solana-foundation/solana-developer-platform/commit/e72927033638ac46aab21d101e64afbf38859477))
* **custody:** group provider and signing code under custody folders ([#2975](https://github.com/solana-foundation/solana-developer-platform/pull/2975)) ([349bb90](https://github.com/solana-foundation/solana-developer-platform/commit/349bb903eccf9ff1ee62d94b033b957d5eee8201))
* **earn:** remove unused storage ([#2907](https://github.com/solana-foundation/solana-developer-platform/pull/2907)) ([c650665](https://github.com/solana-foundation/solana-developer-platform/commit/c650665284c1d407700f341ad536b09fe74a8766))
* **api:** clarify platform routes and signed webhook migration ([#2929](https://github.com/solana-foundation/solana-developer-platform/pull/2929)) ([317e1fd](https://github.com/solana-foundation/solana-developer-platform/commit/317e1fd875bd6dc36605acc7d5331ae0962e3572))
* **api:** name wallet managed-signing and custody setup routes ([#2928](https://github.com/solana-foundation/solana-developer-platform/pull/2928)) ([9aaca2c](https://github.com/solana-foundation/solana-developer-platform/commit/9aaca2cf9e74c67a28335cbc7cfb39381a537e09))
* **api:** clarify issuance and asset-profile routes ([#2926](https://github.com/solana-foundation/solana-developer-platform/pull/2926)) ([0319bff](https://github.com/solana-foundation/solana-developer-platform/commit/0319bff1ff15f873c3ca2c0cc39d987c2550aefe))
* **api:** clarify payments, ramps and DvP route names ([#2925](https://github.com/solana-foundation/solana-developer-platform/pull/2925)) ([d804288](https://github.com/solana-foundation/solana-developer-platform/commit/d80428815ecd8c0a4d141ba2a0efeba9fbbd8c8c))
* **api:** rename Earn routes to explicit flow families ([#2913](https://github.com/solana-foundation/solana-developer-platform/pull/2913)) ([ca6f941](https://github.com/solana-foundation/solana-developer-platform/commit/ca6f9411297c9dd8ab9223befb73f9d59903aa6f))

### Maintenance

* **db:** list main's shipped 0305 pair with the migration-number exceptions ([#3292](https://github.com/solana-foundation/solana-developer-platform/pull/3292)) ([3d48d0a](https://github.com/solana-foundation/solana-developer-platform/commit/3d48d0aa1eb2a59087c42813505ec1d8d5207d81))
* **safe-proxy:** expect no organization on startup refusals ([#3285](https://github.com/solana-foundation/solana-developer-platform/pull/3285)) ([85082c2](https://github.com/solana-foundation/solana-developer-platform/commit/85082c283dea8d720017299ebe93c2f8b4ae1087))
* **api:** scale down the PII retention backlog test ([#3238](https://github.com/solana-foundation/solana-developer-platform/pull/3238)) ([153cbaf](https://github.com/solana-foundation/solana-developer-platform/commit/153cbaf65263c28951777d11e8ae2eb8d81a296f))
* **earn:** run the deployed Kora image in the local harness ([#3228](https://github.com/solana-foundation/solana-developer-platform/pull/3228)) ([410047c](https://github.com/solana-foundation/solana-developer-platform/commit/410047ca8aa75f533e47a618360f1e93a5fd1c7a))
* **api:** link the prod migration approval run from the deploy message ([#3198](https://github.com/solana-foundation/solana-developer-platform/pull/3198)) ([28cf3e9](https://github.com/solana-foundation/solana-developer-platform/commit/28cf3e9accb5d8b08b758469e375fa8ce38981af))
* **api:** name who can approve a prod migration run in its summary ([#3197](https://github.com/solana-foundation/solana-developer-platform/pull/3197)) ([4f428de](https://github.com/solana-foundation/solana-developer-platform/commit/4f428dec777d2cf13dfa1b881e43c7cdb84318fa))
* **images:** tag the sdp-api image only after it is signed ([#3180](https://github.com/solana-foundation/solana-developer-platform/pull/3180)) ([d3740f8](https://github.com/solana-foundation/solana-developer-platform/commit/d3740f89d09ef15ea494cad5ce2758b3597ec3a0))
* **ci:** drop self-hosting Docker checks from required status checks ([#3173](https://github.com/solana-foundation/solana-developer-platform/pull/3173)) ([678631a](https://github.com/solana-foundation/solana-developer-platform/commit/678631a0ef34a3c0801c05de9b8f34cfcfd85142))
* **api:** reuse one Fireblocks CSR key pair per suite ([#3172](https://github.com/solana-foundation/solana-developer-platform/pull/3172)) ([0f95fb5](https://github.com/solana-foundation/solana-developer-platform/commit/0f95fb5770a13ea9329b652564ab639e30eb088c))
* **surfpool:** bump @solana/surfpool to 1.9.0 for Alpenglow finality ([#3162](https://github.com/solana-foundation/solana-developer-platform/pull/3162)) ([22db1c4](https://github.com/solana-foundation/solana-developer-platform/commit/22db1c4a282fdf07ff5835b3d7d81cf424ffb8a9))
* **deploy:** an sdp-api deploy waits until Safe Proxy serves the commit it needs ([#3153](https://github.com/solana-foundation/solana-developer-platform/pull/3153)) ([15d61d6](https://github.com/solana-foundation/solana-developer-platform/commit/15d61d6286830177c63e05c9e2c423aea2d99be4))
* **web:** keep a failed org switch from breaking later dashboard specs ([#3102](https://github.com/solana-foundation/solana-developer-platform/pull/3102)) ([db269ad](https://github.com/solana-foundation/solana-developer-platform/commit/db269adf3b194a32234217135dff63836f93c35f))
* run the PR title check on pull_request ([#3059](https://github.com/solana-foundation/solana-developer-platform/pull/3059)) ([8c2608d](https://github.com/solana-foundation/solana-developer-platform/commit/8c2608df3ff5470905647a3c8f13f12365a7c20f))
* drop the retired api.solana.com host ([#3042](https://github.com/solana-foundation/solana-developer-platform/pull/3042)) ([50821a6](https://github.com/solana-foundation/solana-developer-platform/commit/50821a637fa63c4f9fa078785c3f793de3dcc3f8))
* **deploy:** retry stage authentication and image pushes ([#3007](https://github.com/solana-foundation/solana-developer-platform/pull/3007)) ([6e81a67](https://github.com/solana-foundation/solana-developer-platform/commit/6e81a6713eddefd8a7a0aa6e867bcf9b9540a125))
* pin two tests that passed for the wrong reason ([#3005](https://github.com/solana-foundation/solana-developer-platform/pull/3005)) ([603e861](https://github.com/solana-foundation/solana-developer-platform/commit/603e8614f3ac9a12996d15eaa57f3899c36dea7e))
* **wallets:** deploy Safe Proxy from its own workflow in each environment ([#2991](https://github.com/solana-foundation/solana-developer-platform/pull/2991)) ([1d0b8ba](https://github.com/solana-foundation/solana-developer-platform/commit/1d0b8ba86197767ac3dbf61c42889d8379ef8617))
* prune custody tests that guard no behaviour ([#2978](https://github.com/solana-foundation/solana-developer-platform/pull/2978)) ([5798274](https://github.com/solana-foundation/solana-developer-platform/commit/5798274e840c9d337e38ce192e654daa8bb8f384))
* close three vacuous green-for-the-wrong-reason spots ([#2985](https://github.com/solana-foundation/solana-developer-platform/pull/2985)) ([09a70a8](https://github.com/solana-foundation/solana-developer-platform/commit/09a70a8aab9f43092211601b21a35ee654df306d))
* **api:** remind authors about sdp-infra when the served path list changes ([#2984](https://github.com/solana-foundation/solana-developer-platform/pull/2984)) ([edfbc08](https://github.com/solana-foundation/solana-developer-platform/commit/edfbc08c8019956382323a52a646c020e4046c1b))
* **payments:** prove revocation wakes pending cancellation ([#2966](https://github.com/solana-foundation/solana-developer-platform/pull/2966)) ([ede7074](https://github.com/solana-foundation/solana-developer-platform/commit/ede707448213d3af0d113ebba89af3ad3050b29b))
* **custody:** prove cancellation after authority changes ([#2965](https://github.com/solana-foundation/solana-developer-platform/pull/2965)) ([ea583ec](https://github.com/solana-foundation/solana-developer-platform/commit/ea583ec08c859d6839396543c96f9b9568c90926))
* **sdp:** fail the CI check scripts' walks closed, and drive them for real ([#2923](https://github.com/solana-foundation/solana-developer-platform/pull/2923)) ([33d3b6c](https://github.com/solana-foundation/solana-developer-platform/commit/33d3b6c4c0fe6789b9e9090fb868898bf0c02f9f))
* **custody:** pin the exact Fireblocks cancellable and cancelled state sets ([#2950](https://github.com/solana-foundation/solana-developer-platform/pull/2950)) ([12f2207](https://github.com/solana-foundation/solana-developer-platform/commit/12f2207d044388d2deee83ffd5fbeb6451baa415))
* **custody:** tighten custody tests to behavior and invariants ([#2936](https://github.com/solana-foundation/solana-developer-platform/pull/2936)) ([986998e](https://github.com/solana-foundation/solana-developer-platform/commit/986998e160eb3b2f06963625044b867f3701d358))
* **payments:** tighten payment request tests to behavior and invariants ([#2935](https://github.com/solana-foundation/solana-developer-platform/pull/2935)) ([45f1f4a](https://github.com/solana-foundation/solana-developer-platform/commit/45f1f4a1ab7f101dee59be44be8a3b2146c86887))
* **payments:** tighten subscription tests to behavior and invariants ([#2934](https://github.com/solana-foundation/solana-developer-platform/pull/2934)) ([a1722b8](https://github.com/solana-foundation/solana-developer-platform/commit/a1722b8e3db3012cd785bc122c99a6e49253c2d0))
* **payments:** tighten batch payment tests to behavior and invariants ([#2933](https://github.com/solana-foundation/solana-developer-platform/pull/2933)) ([704b00a](https://github.com/solana-foundation/solana-developer-platform/commit/704b00a77ed8fc923cfa0440829cd537f1716cb0))
* **payments:** tighten single-payment tests to behavior and invariants ([#2921](https://github.com/solana-foundation/solana-developer-platform/pull/2921)) ([737d3ec](https://github.com/solana-foundation/solana-developer-platform/commit/737d3ec39ffba139231f93b2a2748d8613db8261))
* finish endpoint-review guidance and test cleanup ([#2930](https://github.com/solana-foundation/solana-developer-platform/pull/2930)) ([6d60941](https://github.com/solana-foundation/solana-developer-platform/commit/6d609416ea57a474876b56d5e5a5c7e582de674a))
* **custody:** keep the Earn Fireblocks proposal-compatibility chunk ([#2870](https://github.com/solana-foundation/solana-developer-platform/pull/2870)) ([6e7b1b3](https://github.com/solana-foundation/solana-developer-platform/commit/6e7b1b35413212ff11ef82d09af97a7b6fca2a8c))
* **web:** move to @sentry/nextjs 11 ([#2947](https://github.com/solana-foundation/solana-developer-platform/pull/2947)) ([3295adb](https://github.com/solana-foundation/solana-developer-platform/commit/3295adb91d92bd38e094d11cf1776dbcf42585b5))
* **deps:** bump next, hono, @hono/node-server, follow-redirects, glob and minimatch to patched releases ([#2946](https://github.com/solana-foundation/solana-developer-platform/pull/2946)) ([7424f13](https://github.com/solana-foundation/solana-developer-platform/commit/7424f13e934f53c915c59ac7173a360e12c9ba9c))
* make four green-for-the-wrong-reason tests bite ([#2912](https://github.com/solana-foundation/solana-developer-platform/pull/2912)) ([22411a2](https://github.com/solana-foundation/solana-developer-platform/commit/22411a25ca9e9887f6e04ad0190068585a0b7e4f))
* **api:** pin the egress readiness map before deriving health cases from it ([#2911](https://github.com/solana-foundation/solana-developer-platform/pull/2911)) ([376c6e0](https://github.com/solana-foundation/solana-developer-platform/commit/376c6e0f90392cb5644d2b84494d07c93bb5bb1a))
* **api:** exercise gateway-auth against the real PrivateChannelError ([#2910](https://github.com/solana-foundation/solana-developer-platform/pull/2910)) ([7ccbd27](https://github.com/solana-foundation/solana-developer-platform/commit/7ccbd27fe8ad6a336d58f1fd4c40652a514d31c6))
* **api:** pin the Fireblocks cancellation status sets by literal ([#2908](https://github.com/solana-foundation/solana-developer-platform/pull/2908)) ([bbba4c7](https://github.com/solana-foundation/solana-developer-platform/commit/bbba4c72c05699d78884748e1fb4a9d1f2a30bdf))
* **deploy:** call the cron Cloud Run service cron, not worker (PRO-2519) ([#2898](https://github.com/solana-foundation/solana-developer-platform/pull/2898)) ([c4c5467](https://github.com/solana-foundation/solana-developer-platform/commit/c4c5467ece29707b8b3fbda1e6570a5dbd254d00))

## [0.90.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.89.0...v0.90.0) (2026-11-18)

### ⚠ BREAKING CHANGES

* **api:** drop the batch options column ([#2849](https://github.com/solana-foundation/solana-developer-platform/pull/2849)) ([f19e47f](https://github.com/solana-foundation/solana-developer-platform/commit/f19e47f6daf41bccea324999327cf75683e14262))

### Features

* **payments:** isolate async custody proposal recovery ([#2865](https://github.com/solana-foundation/solana-developer-platform/pull/2865)) ([d23c61c](https://github.com/solana-foundation/solana-developer-platform/commit/d23c61c7e2c47f0d456800a9f5c50fd5dd11ebf1))
* **web:** label the hosted sandbox Devnet instead of Beta ([#2901](https://github.com/solana-foundation/solana-developer-platform/pull/2901)) ([f5805e3](https://github.com/solana-foundation/solana-developer-platform/commit/f5805e3c7571aedb97bc40be1af13826bef3b4a7))
* **release:** run only Earn at beta; subscriptions and Fireblocks BYOK to experimental ([#2885](https://github.com/solana-foundation/solana-developer-platform/pull/2885)) ([01a9bcb](https://github.com/solana-foundation/solana-developer-platform/commit/01a9bcb240d327df53d17a3a0995a5571a3c428d))
* **api:** post mainnet access requests and a daily growth summary to Slack ([#2896](https://github.com/solana-foundation/solana-developer-platform/pull/2896)) ([8e849b2](https://github.com/solana-foundation/solana-developer-platform/commit/8e849b2a07bfe85d5af23f8087e4ca6e4b678d65))
* **custody:** stabilize Fireblocks proposals and reconciliation ([#2887](https://github.com/solana-foundation/solana-developer-platform/pull/2887)) ([07c606e](https://github.com/solana-foundation/solana-developer-platform/commit/07c606eae17fca7543b9c6cdf6aa53966f4b4e62))
* **web:** a mainnet-only deployment locks unapproved orgs and links the hosted sandbox ([#2878](https://github.com/solana-foundation/solana-developer-platform/pull/2878)) ([d96a698](https://github.com/solana-foundation/solana-developer-platform/commit/d96a6989e58d4f7e6a7ab686d05b24aa01435fad))
* **api:** a deployment can serve mainnet only ([#2875](https://github.com/solana-foundation/solana-developer-platform/pull/2875)) ([edf7b8e](https://github.com/solana-foundation/solana-developer-platform/commit/edf7b8ecc946f61b054e12fb5379da2d167ec085))
* **docs:** send account links to the docs' own dashboard ([#2879](https://github.com/solana-foundation/solana-developer-platform/pull/2879)) ([07ca6cd](https://github.com/solana-foundation/solana-developer-platform/commit/07ca6cd1748ee49179e0c5a24e37787e1eff5f6c))
* **custody:** open every custody provider to all organizations ([#2868](https://github.com/solana-foundation/solana-developer-platform/pull/2868)) ([f611090](https://github.com/solana-foundation/solana-developer-platform/commit/f6110903801728b5e95a948418c18a493644f1fe))
* **web:** ask for a Solana Foundation contact on mainnet requests ([#2872](https://github.com/solana-foundation/solana-developer-platform/pull/2872)) ([9bd9eb4](https://github.com/solana-foundation/solana-developer-platform/commit/9bd9eb44e954ba272dae2152425ba8470f49f016))
* **payments:** persist initiating transfer principal ([#2864](https://github.com/solana-foundation/solana-developer-platform/pull/2864)) ([d86d9c3](https://github.com/solana-foundation/solana-developer-platform/commit/d86d9c3ec9550b5c8c69bb29ca31b02f82e18c32))

### Bug Fixes

* **api:** name the nested approval key in the mainnet request email ([#2899](https://github.com/solana-foundation/solana-developer-platform/pull/2899)) ([538b329](https://github.com/solana-foundation/solana-developer-platform/commit/538b329137040658bf8b9faab2d1ed2ae02998b7))
* **web:** link beta's locked Production row to the mainnet host ([#2897](https://github.com/solana-foundation/solana-developer-platform/pull/2897)) ([68373d1](https://github.com/solana-foundation/solana-developer-platform/commit/68373d1581543eacc94838b65dfde3a334dcd917))
* **web:** key earn program withdrawals on the shared action key, not … ([#2891](https://github.com/solana-foundation/solana-developer-platform/pull/2891)) ([b9c932d](https://github.com/solana-foundation/solana-developer-platform/commit/b9c932d92fa41ee4af7c09069874d71ecb86c5d7))
* **web:** draw the Beta badge as the design system's filled chip ([#2883](https://github.com/solana-foundation/solana-developer-platform/pull/2883)) ([dbde7c1](https://github.com/solana-foundation/solana-developer-platform/commit/dbde7c13ef89b18ff20fe80b19a7ecac82cf97a2))
* **web:** end an integration's status at the row edge when it has no chevron ([#2847](https://github.com/solana-foundation/solana-developer-platform/pull/2847)) ([d3f6b8f](https://github.com/solana-foundation/solana-developer-platform/commit/d3f6b8f6b47aac4dfc4bade5072d5ee2128f32cc))
* **docs:** link a production build to its configured dashboard ([#2874](https://github.com/solana-foundation/solana-developer-platform/pull/2874)) ([fa8d80f](https://github.com/solana-foundation/solana-developer-platform/commit/fa8d80f2bbc73fdc9ec614ea4da1d4e12cf40f08))
* **api:** boot a devnet-only deployment without a mainnet RPC pool ([#2869](https://github.com/solana-foundation/solana-developer-platform/pull/2869)) ([c3a6230](https://github.com/solana-foundation/solana-developer-platform/commit/c3a6230c7b334338fbb629c864dcb2a22199d057))
* **api:** drop the batch options column ([#2849](https://github.com/solana-foundation/solana-developer-platform/pull/2849)) ([f19e47f](https://github.com/solana-foundation/solana-developer-platform/commit/f19e47f6daf41bccea324999327cf75683e14262))

### Documentation

* **web:** document the sandbox on platform-beta and mainnet on platform ([#2900](https://github.com/solana-foundation/solana-developer-platform/pull/2900)) ([eae8aa2](https://github.com/solana-foundation/solana-developer-platform/commit/eae8aa26ae3b282e5a24db41b359a2b4b281d6ca))
* **ops:** move the beta cutover runbook out of the public repo ([#2893](https://github.com/solana-foundation/solana-developer-platform/pull/2893)) ([37681a6](https://github.com/solana-foundation/solana-developer-platform/commit/37681a6f318b5a34100774f7b1c20bbcf07fa2d0))

### Refactors

* **payments:** route Fireblocks transfers through the custody waist ([#2863](https://github.com/solana-foundation/solana-developer-platform/pull/2863)) ([f377433](https://github.com/solana-foundation/solana-developer-platform/commit/f3774339ec0b65ffab16252fc86c16e73081a4ff))

### Maintenance

* close four green-for-the-wrong-reason holes the hunt found ([#2890](https://github.com/solana-foundation/solana-developer-platform/pull/2890)) ([15141ef](https://github.com/solana-foundation/solana-developer-platform/commit/15141efdcb6f768cd7982a06ce1b908c65712143))
* **web:** pin statusVariant by status instead of echoing the production tone map ([#2892](https://github.com/solana-foundation/solana-developer-platform/pull/2892)) ([bc8aadd](https://github.com/solana-foundation/solana-developer-platform/commit/bc8aadda5025d4402219324a135d9ced59357d6a))
* **deploy:** deploy and smoke the beta host in its own GCP project ([#2712](https://github.com/solana-foundation/solana-developer-platform/pull/2712)) ([7e1753f](https://github.com/solana-foundation/solana-developer-platform/commit/7e1753fec1540efe85da13fb0a1cd7a8b6ac9765))
* **web:** pace dashboard e2e under the API rate limit and pin the sign-in org ([#2881](https://github.com/solana-foundation/solana-developer-platform/pull/2881)) ([9285c5d](https://github.com/solana-foundation/solana-developer-platform/commit/9285c5d61149ca21afa932cf639d7bcfd00c8e56))
* **api:** accept the shipped 0226 migration pair in the numbering test ([#2873](https://github.com/solana-foundation/solana-developer-platform/pull/2873)) ([d30a037](https://github.com/solana-foundation/solana-developer-platform/commit/d30a037502301ec057475dc2b4aa424f05faa69e))

## [0.89.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.88.0...v0.89.0) (2026-11-11)

### ⚠ BREAKING CHANGES

* **payments:** batch payouts take no execution options ([#2848](https://github.com/solana-foundation/solana-developer-platform/pull/2848)) ([645a68b](https://github.com/solana-foundation/solana-developer-platform/commit/645a68bda8ac30d0f89423a0f987aa980ac0eb7f))

### Features

* **earn:** publish docs through standard release channels ([#2821](https://github.com/solana-foundation/solana-developer-platform/pull/2821)) ([7bd8577](https://github.com/solana-foundation/solana-developer-platform/commit/7bd8577e3391f8e14612ccfbd869b667a28c807d))
* **api:** guard a devnet-only deployment ([#2714](https://github.com/solana-foundation/solana-developer-platform/pull/2714)) ([aee503b](https://github.com/solana-foundation/solana-developer-platform/commit/aee503b2b3de6258df202e2e5936e3040f888a2c))

### Bug Fixes

* **ops:** read execution logs through the job-scoped log view ([#2688](https://github.com/solana-foundation/solana-developer-platform/pull/2688)) ([24ebe11](https://github.com/solana-foundation/solana-developer-platform/commit/24ebe11f49662c4a4405e5a6748651022375e39e))
* **payments:** batch payouts take no execution options ([#2848](https://github.com/solana-foundation/solana-developer-platform/pull/2848)) ([645a68b](https://github.com/solana-foundation/solana-developer-platform/commit/645a68bda8ac30d0f89423a0f987aa980ac0eb7f))
* **web:** drop compliance wording from the homepage ([#2860](https://github.com/solana-foundation/solana-developer-platform/pull/2860)) ([70ae562](https://github.com/solana-foundation/solana-developer-platform/commit/70ae562e777aa24d1c2c5ea06c8f6ca18410f885))

### Documentation

* add Fireblocks BYOK setup guide ([#2862](https://github.com/solana-foundation/solana-developer-platform/pull/2862)) ([af670e4](https://github.com/solana-foundation/solana-developer-platform/commit/af670e46889ed7964a708301dfa5129f25f20f04))

## [0.88.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.87.0...v0.88.0) (2026-11-10)

### Features

* **web:** send feedback to the SDP team and align mainnet copy with Hoodies' design ([#2846](https://github.com/solana-foundation/solana-developer-platform/pull/2846)) ([ffb2343](https://github.com/solana-foundation/solana-developer-platform/commit/ffb2343e28d67c9a32fa89de86b19db732c8ebc5))
* **api:** attribute every managed-pool RPC attempt to its route or cron job ([#2851](https://github.com/solana-foundation/solana-developer-platform/pull/2851)) ([c30958b](https://github.com/solana-foundation/solana-developer-platform/commit/c30958b2cde51c399e0ba5ed0e70c02e2d5f7c75))
* **api:** add retention policy and cleanup worker ([#2839](https://github.com/solana-foundation/solana-developer-platform/pull/2839)) ([5a4b855](https://github.com/solana-foundation/solana-developer-platform/commit/5a4b85579059c64b9fdc8f7c07d9b1f7739b09a6))
* **earn:** add Plume RWA provider ([#2694](https://github.com/solana-foundation/solana-developer-platform/pull/2694)) ([e09269d](https://github.com/solana-foundation/solana-developer-platform/commit/e09269d239559cb7d4fcacb929f054a11a36d2c0))
* **earn:** add WisdomTree moderator KYC and KYB onboarding ([#2693](https://github.com/solana-foundation/solana-developer-platform/pull/2693)) ([f8e1c1f](https://github.com/solana-foundation/solana-developer-platform/commit/f8e1c1f716683b87305a126301067f6d8b4d939a))
* **api:** log BYOK signing calls with custody mode and cluster ([#2813](https://github.com/solana-foundation/solana-developer-platform/pull/2813)) ([8d6d1af](https://github.com/solana-foundation/solana-developer-platform/commit/8d6d1afc950da4bb3dd256ec19ff0f1b8dfcf35c))
* **web:** show Production locked in the workspace switcher until mainnet access ([#2823](https://github.com/solana-foundation/solana-developer-platform/pull/2823)) ([2ba9571](https://github.com/solana-foundation/solana-developer-platform/commit/2ba95717e2fd2007f21163df22100b24442ecc34))
* **web:** provider page states from the integrations read; old catalog vocabulary removed ([#2814](https://github.com/solana-foundation/solana-developer-platform/pull/2814)) ([ccf31cb](https://github.com/solana-foundation/solana-developer-platform/commit/ccf31cb30d856b1dd8cb49e1774d068efda0f23b))
* **api:** project integrations read and the catalog built on it ([#2812](https://github.com/solana-foundation/solana-developer-platform/pull/2812)) ([6be2c29](https://github.com/solana-foundation/solana-developer-platform/commit/6be2c29813e30cf45a1f88bca0eb223765192ad2))
* **api:** generate the served path list from the mounted routes ([#2817](https://github.com/solana-foundation/solana-developer-platform/pull/2817)) ([47e0b2d](https://github.com/solana-foundation/solana-developer-platform/commit/47e0b2db93831a4df9479dc158e8de027f0f99be))
* **web:** account menu opens upward with full-width separators and the refreshed design ([#2816](https://github.com/solana-foundation/solana-developer-platform/pull/2816)) ([deb1667](https://github.com/solana-foundation/solana-developer-platform/commit/deb1667d1a9ac42b69601429c523012578ae13fb))
* **api:** log custody credential setup with its cluster ([#2811](https://github.com/solana-foundation/solana-developer-platform/pull/2811)) ([605333d](https://github.com/solana-foundation/solana-developer-platform/commit/605333dc38423964b9191a708dc3ee85d1c7179a))

### Bug Fixes

* **web:** homepage edits ([#2708](https://github.com/solana-foundation/solana-developer-platform/pull/2708)) ([de658d4](https://github.com/solana-foundation/solana-developer-platform/commit/de658d4a7874f83c3a6b95e0ee6692d41e427baa))
* **payments:** bind recurring claims to active recipients ([#2855](https://github.com/solana-foundation/solana-developer-platform/pull/2855)) ([a931822](https://github.com/solana-foundation/solana-developer-platform/commit/a931822fc198d992adb00779c01bac4516c07120))
* **payments:** answer a sum or product past the amount range with a bad request ([#2854](https://github.com/solana-foundation/solana-developer-platform/pull/2854)) ([9d9ab07](https://github.com/solana-foundation/solana-developer-platform/commit/9d9ab07c820542b30f17fb0ffbd814d94113758f))
* **api:** decide a wallet create's rerun before its replay lookup ([#2845](https://github.com/solana-foundation/solana-developer-platform/pull/2845)) ([82e7a10](https://github.com/solana-foundation/solana-developer-platform/commit/82e7a1028c01b676af06e37ab6a73e89dcc9d260))
* **api:** rerun a failed wallet create on providers that dedupe on its request id ([#2842](https://github.com/solana-foundation/solana-developer-platform/pull/2842)) ([52e4261](https://github.com/solana-foundation/solana-developer-platform/commit/52e426190f58e9eab802891c15b8c77b22e17e22))
* **web:** resend a kept key on money routes however old it is ([#2841](https://github.com/solana-foundation/solana-developer-platform/pull/2841)) ([3f33b10](https://github.com/solana-foundation/solana-developer-platform/commit/3f33b10c3290b77d7a3d23881dde1633b9e51319))
* **api:** log a failed invitation as an event, not as its message ([#2844](https://github.com/solana-foundation/solana-developer-platform/pull/2844)) ([bdadd4f](https://github.com/solana-foundation/solana-developer-platform/commit/bdadd4fc524867d4924d4534e17d8d7d52dd4837))
* **api:** store only what we need about /pay payers, deleted users and provider errors ([#2833](https://github.com/solana-foundation/solana-developer-platform/pull/2833)) ([db7aad8](https://github.com/solana-foundation/solana-developer-platform/commit/db7aad82bf1e551b63383a4893b68f1b6d8342b9))
* **payments:** bind recurring edits and activation to the reviewed version ([#2831](https://github.com/solana-foundation/solana-developer-platform/pull/2831)) ([0418bba](https://github.com/solana-foundation/solana-developer-platform/commit/0418bba065ff16354fd6b0b64c3af9b027eddf65))
* **web:** keep dashboard keys and one-time secrets inside their scope and lifetime ([#2834](https://github.com/solana-foundation/solana-developer-platform/pull/2834)) ([e1cc2e1](https://github.com/solana-foundation/solana-developer-platform/commit/e1cc2e13c8cf8f790c5363580496c5f203564f12))
* **docs:** drop the session-only wallet setup from the public API, and reuse sample keys on retry ([#2836](https://github.com/solana-foundation/solana-developer-platform/pull/2836)) ([a12a113](https://github.com/solana-foundation/solana-developer-platform/commit/a12a1132528724b3157865ce16fecb7bb41f099d))
* **payments:** re-read batch recipients' counterparty accounts at admission ([#2830](https://github.com/solana-foundation/solana-developer-platform/pull/2830)) ([78a7ebb](https://github.com/solana-foundation/solana-developer-platform/commit/78a7ebb780da94e52f80a05877666ca043289217))
* **rpc:** read a placeholder RPC slot as unset (HOO-2338) ([#2838](https://github.com/solana-foundation/solana-developer-platform/pull/2838)) ([6eb6ad7](https://github.com/solana-foundation/solana-developer-platform/commit/6eb6ad7f6a5d2ff46e244b23caa144c8c70962ea))
* **earn:** use public API base URL in integration snippet ([#2832](https://github.com/solana-foundation/solana-developer-platform/pull/2832)) ([cbaa2bc](https://github.com/solana-foundation/solana-developer-platform/commit/cbaa2bc391d12a6d646444c0c33cecf9d3745373))
* **web:** send the Vercel bot-protection bypass header from the stage smoke ([#2837](https://github.com/solana-foundation/solana-developer-platform/pull/2837)) ([9fb3253](https://github.com/solana-foundation/solana-developer-platform/commit/9fb325355fad713653c9ace3a51459b23cbcf067))
* **web:** keep Clerk sign-in redirects on SDP's own origin ([#2829](https://github.com/solana-foundation/solana-developer-platform/pull/2829)) ([be40449](https://github.com/solana-foundation/solana-developer-platform/commit/be404492897941259a54c755b4270b2a61c7f3fb))
* **earn:** keep withdrawals recoverable ([#2807](https://github.com/solana-foundation/solana-developer-platform/pull/2807)) ([e08e4db](https://github.com/solana-foundation/solana-developer-platform/commit/e08e4db0cab71bd6053ad16986a12aea781c3c8e))
* **web:** set the API keys page in the page column ([#2822](https://github.com/solana-foundation/solana-developer-platform/pull/2822)) ([5a045f8](https://github.com/solana-foundation/solana-developer-platform/commit/5a045f8854e1b344082466bec628ede2a90dfa5d))
* **web:** correct issuance counts, confirm amounts and signer pickers ([#2794](https://github.com/solana-foundation/solana-developer-platform/pull/2794)) ([fe359dd](https://github.com/solana-foundation/solana-developer-platform/commit/fe359ddcfb6b2c7e515c317f1846016512d6030e))
* **api:** answer signer config errors at 503, declare payments 5xx ([#2795](https://github.com/solana-foundation/solana-developer-platform/pull/2795)) ([7f89490](https://github.com/solana-foundation/solana-developer-platform/commit/7f89490aa3b4eef5e76b082d1363da09652100b8))
* **env:** stop telling operators to fund CUSTODY_PRIVATE_KEY ([#2791](https://github.com/solana-foundation/solana-developer-platform/pull/2791)) ([63f1a6e](https://github.com/solana-foundation/solana-developer-platform/commit/63f1a6e0c3ed3e1d25d50ccf129bbe6eaf85953b))
* **api:** answer only documented error codes from the error handler ([#2792](https://github.com/solana-foundation/solana-developer-platform/pull/2792)) ([6104fac](https://github.com/solana-foundation/solana-developer-platform/commit/6104facc06ff2a69bb71d7138f95e64c9dde98a8))

### Documentation

* **docs:** lead the docs home with devnet and mainnet, not projects ([#2820](https://github.com/solana-foundation/solana-developer-platform/pull/2820)) ([306f223](https://github.com/solana-foundation/solana-developer-platform/commit/306f22342f2e9dd4aed9280c7ba9795c02529d52))

### Refactors

* hold each endpoint's genesis proof as one explicit state ([#2852](https://github.com/solana-foundation/solana-developer-platform/pull/2852)) ([c8db920](https://github.com/solana-foundation/solana-developer-platform/commit/c8db920b69b7a725a0a55f2abe2bd6e380d38932))
* **web:** remove Payments demo mode ([#2810](https://github.com/solana-foundation/solana-developer-platform/pull/2810)) ([4789ef6](https://github.com/solana-foundation/solana-developer-platform/commit/4789ef653cd86d532726854a9367ea0a5fc1ab19))

### Maintenance

* **api:** pin the sponsor's sign-time refusal of a disabled movement ([#2840](https://github.com/solana-foundation/solana-developer-platform/pull/2840)) ([d41ffa0](https://github.com/solana-foundation/solana-developer-platform/commit/d41ffa016b4b1c6e3abc5833ee6020edca3c2f85))

## [0.87.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.86.0...v0.87.0) (2026-11-06)

### ⚠ BREAKING CHANGES

* **api:** require an API key on every Earn route ([#2540](https://github.com/solana-foundation/solana-developer-platform/pull/2540)) ([f91c94a](https://github.com/solana-foundation/solana-developer-platform/commit/f91c94a29c1f7f5692f5ece99edb0fc58592b9d0))
* **payments:** one naming convention for managed ramp keys ([#2496](https://github.com/solana-foundation/solana-developer-platform/pull/2496)) ([f43f793](https://github.com/solana-foundation/solana-developer-platform/commit/f43f793d49b175eb4934d47c6d8f4d486158beda))
* **payments:** the Fee Payer reads the cluster scope; Kora only, sponsored sends on the pool ([#2438](https://github.com/solana-foundation/solana-developer-platform/pull/2438)) ([cf4e5aa](https://github.com/solana-foundation/solana-developer-platform/commit/cf4e5aa2f807a6b304b296ec2a89f09d5fe21f9d))
* **db:** drop the legacy API-key schema after the code ships ([#2398](https://github.com/solana-foundation/solana-developer-platform/pull/2398)) ([af98fcc](https://github.com/solana-foundation/solana-developer-platform/commit/af98fcc1ce4500f6a4e06fc2fbd1e4dad250ee82))
* **api:** authorize every API-key request from its live row; keys can't manage keys ([#2393](https://github.com/solana-foundation/solana-developer-platform/pull/2393)) ([7916af1](https://github.com/solana-foundation/solana-developer-platform/commit/7916af16adfdae19cbbd25deb45f4cc0acef58d6))

### Features

* **docs:** API reference sidebar, section highlight and cleaner code panels ([#2757](https://github.com/solana-foundation/solana-developer-platform/pull/2757)) ([e3ecedc](https://github.com/solana-foundation/solana-developer-platform/commit/e3ecedcefded22a4107946c7dec3b3c1a9d16f00))
* **web:** organization settings on the cardless refresh design ([#2735](https://github.com/solana-foundation/solana-developer-platform/pull/2735)) ([a5029e6](https://github.com/solana-foundation/solana-developer-platform/commit/a5029e67250f2111bce5e5c2013b5e4d4468b6c4))
* **ip:** share IP range parsing in a new @sdp/ip package ([#2736](https://github.com/solana-foundation/solana-developer-platform/pull/2736)) ([cfbdeed](https://github.com/solana-foundation/solana-developer-platform/commit/cfbdeeded552c81c50c759cbb756a573859dfe9a))
* **web:** org picker with environments, account menu and Account page ([#2734](https://github.com/solana-foundation/solana-developer-platform/pull/2734)) ([f67be6d](https://github.com/solana-foundation/solana-developer-platform/commit/f67be6dd9300e165268238e99d5c72349e81e78a))
* **web:** publish Legal's Terms of Use at /terms ([#2711](https://github.com/solana-foundation/solana-developer-platform/pull/2711)) ([f8ac5c2](https://github.com/solana-foundation/solana-developer-platform/commit/f8ac5c2adbdfd3af03d9543e86c52d2c35f4c009))
* **payments:** move direct subscriptions to beta and list recurring collection history ([#2605](https://github.com/solana-foundation/solana-developer-platform/pull/2605)) ([2c9b06c](https://github.com/solana-foundation/solana-developer-platform/commit/2c9b06cba8d521fc2ded0a7f3d9315a5c2cd31ed))
* **payments:** tie single transfers to the contact account they pay ([#2699](https://github.com/solana-foundation/solana-developer-platform/pull/2699)) ([5954d0d](https://github.com/solana-foundation/solana-developer-platform/commit/5954d0d329696b5c808fb1a11c69a0cfb8773ecb))
* **ops:** add audited organization suspension ([#2690](https://github.com/solana-foundation/solana-developer-platform/pull/2690)) ([0edd3fe](https://github.com/solana-foundation/solana-developer-platform/commit/0edd3fe2ba2f96d8b13bf50d4f23d43e546d7b52))
* **api:** email organization admins on money movement and config changes ([#2664](https://github.com/solana-foundation/solana-developer-platform/pull/2664)) ([cde5e3c](https://github.com/solana-foundation/solana-developer-platform/commit/cde5e3ca6f15d13f3b05d3763c4aa0c6613b1c1e))
* **web:** request mainnet access from organization settings ([#2649](https://github.com/solana-foundation/solana-developer-platform/pull/2649)) ([cc068d8](https://github.com/solana-foundation/solana-developer-platform/commit/cc068d8c5244a022b89a360436bc8aefd2a84b4c))
* **payments:** log the pause's error code and test drained and revoked pauses ([#2667](https://github.com/solana-foundation/solana-developer-platform/pull/2667)) ([be10fcd](https://github.com/solana-foundation/solana-developer-platform/commit/be10fcdffbad79ac6deab18ea1ed9c89577629a9))
* **web:** restyle sign-in and sign-up on the 2026 design system ([#2686](https://github.com/solana-foundation/solana-developer-platform/pull/2686)) ([582d48d](https://github.com/solana-foundation/solana-developer-platform/commit/582d48d0331a95c3f826173c0fb9ee0b8d67a5c5))
* **ops:** run incident scripts against prod/stage from gated CI workflows ([#2660](https://github.com/solana-foundation/solana-developer-platform/pull/2660)) ([f0fd713](https://github.com/solana-foundation/solana-developer-platform/commit/f0fd7130f813ac7a1bcfcc07b3b1ec4ec7ecc0e8))
* **web:** new homepage design ([#2657](https://github.com/solana-foundation/solana-developer-platform/pull/2657)) ([7af6d2f](https://github.com/solana-foundation/solana-developer-platform/commit/7af6d2ffc1cc51b712c1d0a6992452630b219d57))
* **docs:** simplify navigation and content ([#2648](https://github.com/solana-foundation/solana-developer-platform/pull/2648)) ([167b7e3](https://github.com/solana-foundation/solana-developer-platform/commit/167b7e355a2eaecb1cdcc02c98e5000d3df47dc7))
* **payments:** end the delegation on cancel and bound the subscription approval ([#2621](https://github.com/solana-foundation/solana-developer-platform/pull/2621)) ([5f566df](https://github.com/solana-foundation/solana-developer-platform/commit/5f566df8d00506019b13f7d86d847139c0ddd817))
* **payments:** pause failing recurring payments on custody policy refusals ([#2606](https://github.com/solana-foundation/solana-developer-platform/pull/2606)) ([686ffdf](https://github.com/solana-foundation/solana-developer-platform/commit/686ffdfdf7ba96de8a2dc866a727cdf28ad3edae))
* **payments:** add paused_reason to recurring payments ([#2599](https://github.com/solana-foundation/solana-developer-platform/pull/2599)) ([e5acd66](https://github.com/solana-foundation/solana-developer-platform/commit/e5acd660ed5f59e5a981542f839fc9acaf5ac0c3))
* **docs:** generate guide API examples ([#2647](https://github.com/solana-foundation/solana-developer-platform/pull/2647)) ([c8db699](https://github.com/solana-foundation/solana-developer-platform/commit/c8db69914685ef3dffbbfc2c80cc9300fafcada8))
* **api:** add composite scope keys for projects, plans, subscriptions and recurring payments ([#2658](https://github.com/solana-foundation/solana-developer-platform/pull/2658)) ([52407d7](https://github.com/solana-foundation/solana-developer-platform/commit/52407d730e684e470bca4a7e73a944f8dc65f361))
* **api:** drop invitations.token_hash ([#2650](https://github.com/solana-foundation/solana-developer-platform/pull/2650)) ([1a1e4ab](https://github.com/solana-foundation/solana-developer-platform/commit/1a1e4ab5e56a65f7ec9767590fc2029818017c9a))
* **api:** make invitations.token_hash nullable ([#2652](https://github.com/solana-foundation/solana-developer-platform/pull/2652)) ([2ae907b](https://github.com/solana-foundation/solana-developer-platform/commit/2ae907bf084cde88a6d786626aeadb4fc80145af))
* **payments:** retry a transfer batch's failed recipients ([#2603](https://github.com/solana-foundation/solana-developer-platform/pull/2603)) ([cba76c9](https://github.com/solana-foundation/solana-developer-platform/commit/cba76c9150307184e7de96d4e4764a3f40ce1ee6))
* **docs:** unify llms.txt generation ([#2646](https://github.com/solana-foundation/solana-developer-platform/pull/2646)) ([b2fcd26](https://github.com/solana-foundation/solana-developer-platform/commit/b2fcd26954fe995227c19ae47e016a0bf07bc3be))
* **docs:** link API operations to dashboard playground ([#2644](https://github.com/solana-foundation/solana-developer-platform/pull/2644)) ([f0f70db](https://github.com/solana-foundation/solana-developer-platform/commit/f0f70db126804ed552abe0aba35625777fd323c9))
* **docs:** complete the generated API reference ([#2637](https://github.com/solana-foundation/solana-developer-platform/pull/2637)) ([9b8b8bc](https://github.com/solana-foundation/solana-developer-platform/commit/9b8b8bcd353d31b219a380e2d23e362aa9553d49))
* **docs:** list each API response's fields under its status ([#2628](https://github.com/solana-foundation/solana-developer-platform/pull/2628)) ([0f919f1](https://github.com/solana-foundation/solana-developer-platform/commit/0f919f11fcb60a341e961230fa77d9bfd8fd3782))
* **docs:** add the API conventions pages ([#2627](https://github.com/solana-foundation/solana-developer-platform/pull/2627)) ([39626ad](https://github.com/solana-foundation/solana-developer-platform/commit/39626ad8c5cf56f575cf2b46441dd5f02d649a8f))
* **docs:** set each API operation's samples in a sticky panel ([#2623](https://github.com/solana-foundation/solana-developer-platform/pull/2623)) ([d3a9c59](https://github.com/solana-foundation/solana-developer-platform/commit/d3a9c59bfe8411c78db0a6804fe40b1a5dded258))
* **members:** list a member's API keys in the removal dialog ([#2620](https://github.com/solana-foundation/solana-developer-platform/pull/2620)) ([c719d0d](https://github.com/solana-foundation/solana-developer-platform/commit/c719d0d23032d10c117a77521782a60899edd2a0))
* **docs:** document every API operation from a shared reference model ([#2622](https://github.com/solana-foundation/solana-developer-platform/pull/2622)) ([e3df70a](https://github.com/solana-foundation/solana-developer-platform/commit/e3df70a33d33081d98df8454594838d382bd18d8))
* **api:** add per-project movement control ([#2619](https://github.com/solana-foundation/solana-developer-platform/pull/2619)) ([ff19db4](https://github.com/solana-foundation/solana-developer-platform/commit/ff19db476e76fa06866a2aaab12387f944585717))
* **docs:** add page actions, an Agent setup menu and SKILL.md ([#2618](https://github.com/solana-foundation/solana-developer-platform/pull/2618)) ([2a8fbb2](https://github.com/solana-foundation/solana-developer-platform/commit/2a8fbb2a6e8587d65944b76d92ba8e380f583136))
* **payments:** cancel payment requests ([#2609](https://github.com/solana-foundation/solana-developer-platform/pull/2609)) ([82340bb](https://github.com/solana-foundation/solana-developer-platform/commit/82340bb6778f775fdd525d8ba2b4ad8e357d6d83))
* **payments:** add payment request cancel columns ([#2608](https://github.com/solana-foundation/solana-developer-platform/pull/2608)) ([27e3418](https://github.com/solana-foundation/solana-developer-platform/commit/27e34180f353fee2def93ce79600fecf1dcfb01d))
* **docs:** move the docs onto the shared refresh tokens and faces ([#2594](https://github.com/solana-foundation/solana-developer-platform/pull/2594)) ([55adc61](https://github.com/solana-foundation/solana-developer-platform/commit/55adc6136e80f7d57f90186ce19ded9ca6e7dce7))
* **web:** put Embedded Yield and its guide on the refresh design ([#2587](https://github.com/solana-foundation/solana-developer-platform/pull/2587)) ([d3a5ebf](https://github.com/solana-foundation/solana-developer-platform/commit/d3a5ebfb2af3fe8a06db8fa516ef5495a92d042f))
* **web:** give Earn's transaction dialogs one refresh frame ([#2586](https://github.com/solana-foundation/solana-developer-platform/pull/2586)) ([b8b6f04](https://github.com/solana-foundation/solana-developer-platform/commit/b8b6f04b73f6d2a0d4f3bffb1d7efe9d985c996f))
* **web:** put Treasury on the refresh design ([#2585](https://github.com/solana-foundation/solana-developer-platform/pull/2585)) ([507f941](https://github.com/solana-foundation/solana-developer-platform/commit/507f941bc2d1f3df1db845045746ee57b698d3af))
* **web:** put the Markets landing on the refresh design ([#2584](https://github.com/solana-foundation/solana-developer-platform/pull/2584)) ([fd2dfac](https://github.com/solana-foundation/solana-developer-platform/commit/fd2dfacd7a87b25f3423fa5ae13bac962c35d7c8))
* use Tokens pricing and expand SDP observability ([#2569](https://github.com/solana-foundation/solana-developer-platform/pull/2569)) ([f577ce2](https://github.com/solana-foundation/solana-developer-platform/commit/f577ce274fe05626984e6715f3174ea9b8b1b2c7))
* **api:** add a read-only organization role ([#2567](https://github.com/solana-foundation/solana-developer-platform/pull/2567)) ([b02ae72](https://github.com/solana-foundation/solana-developer-platform/commit/b02ae7237789b31f6bfa081b8796e8068f2c54f7))
* **api:** accept the gateway's signed X-SF-Identity alongside keys ([#2538](https://github.com/solana-foundation/solana-developer-platform/pull/2538)) ([68310cc](https://github.com/solana-foundation/solana-developer-platform/commit/68310cc4ed3e586af034b6de92771d38b928f4ba))
* **api:** constrain organization member roles and statuses and drop project roles ([#2514](https://github.com/solana-foundation/solana-developer-platform/pull/2514)) ([6943f2a](https://github.com/solana-foundation/solana-developer-platform/commit/6943f2a32e7c37f94d50bddf6e738f22f94b811c))
* **web:** gates read the SDP role, members manage roles and leave, new people create their organization ([#2513](https://github.com/solana-foundation/solana-developer-platform/pull/2513)) ([69286e0](https://github.com/solana-foundation/solana-developer-platform/commit/69286e06ff8094359ce711d5e8be1b375c045cc9))
* **api:** SDP creates organizations and Clerk role claims stop reaching the API ([#2512](https://github.com/solana-foundation/solana-developer-platform/pull/2512)) ([a05663d](https://github.com/solana-foundation/solana-developer-platform/commit/a05663de0f94ac0c62048eb5c9faddc1ed96bd01))
* **api:** Clerk writes name no person and webhooks no longer write membership ([#2510](https://github.com/solana-foundation/solana-developer-platform/pull/2510)) ([fe4018e](https://github.com/solana-foundation/solana-developer-platform/commit/fe4018e70403fb1d33b7ffbe8a0545cd9315e78c))
* **api:** one pending invitation per address per organization ([#2506](https://github.com/solana-foundation/solana-developer-platform/pull/2506)) ([2ea8fe9](https://github.com/solana-foundation/solana-developer-platform/commit/2ea8fe9c725c1e178a440b46edc51bad6b252472))
* **api:** SDP owns admission and organization roles ([#2504](https://github.com/solana-foundation/solana-developer-platform/pull/2504)) ([a8b4831](https://github.com/solana-foundation/solana-developer-platform/commit/a8b4831383c769334790ecae0dabb31c96bc8a5a))
* **api:** record an organization's creator, one per person ([#2503](https://github.com/solana-foundation/solana-developer-platform/pull/2503)) ([4aa66c1](https://github.com/solana-foundation/solana-developer-platform/commit/4aa66c1e349b8942cec20a6aa99ea2c06cafeaed))
* **api:** issue keys in the shared sf_ format ([#2537](https://github.com/solana-foundation/solana-developer-platform/pull/2537)) ([4b7b70b](https://github.com/solana-foundation/solana-developer-platform/commit/4b7b70b08311a6305a87dbe36721f47a0c2e8b17))
* **earn:** read every Earn RPC from the cluster scope ([#2544](https://github.com/solana-foundation/solana-developer-platform/pull/2544)) ([5fec172](https://github.com/solana-foundation/solana-developer-platform/commit/5fec172b530a95d47b5370f022af97b6a5bc5fa3))
* **api:** require an API key on every Earn route ([#2540](https://github.com/solana-foundation/solana-developer-platform/pull/2540)) ([f91c94a](https://github.com/solana-foundation/solana-developer-platform/commit/f91c94a29c1f7f5692f5ece99edb0fc58592b9d0))
* **earn:** run the Earn crons once per environment ([#2539](https://github.com/solana-foundation/solana-developer-platform/pull/2539)) ([1ab14de](https://github.com/solana-foundation/solana-developer-platform/commit/1ab14de1b01f2ffffb010ef494f39270fa2e73a1))
* **custody:** Fireblocks BYOK ([#2455](https://github.com/solana-foundation/solana-developer-platform/pull/2455)) ([47c19bf](https://github.com/solana-foundation/solana-developer-platform/commit/47c19bfaee6b76fb171c05eb0633dd6b71afe285))
* **payments:** settle payment requests in background crons ([#2515](https://github.com/solana-foundation/solana-developer-platform/pull/2515)) ([e75b402](https://github.com/solana-foundation/solana-developer-platform/commit/e75b4027096fb430526c5940d4dee385fd54a238))
* **payments:** one naming convention for managed ramp keys ([#2496](https://github.com/solana-foundation/solana-developer-platform/pull/2496)) ([f43f793](https://github.com/solana-foundation/solana-developer-platform/commit/f43f793d49b175eb4934d47c6d8f4d486158beda))
* **sponsorship:** store each reservation's last valid block height ([#2507](https://github.com/solana-foundation/solana-developer-platform/pull/2507)) ([e1ed0db](https://github.com/solana-foundation/solana-developer-platform/commit/e1ed0db8b2e386769a42f0cbed5a3d19dfe9f065))
* **payments:** revoke a wallet's Subscriptions authority once its recurring payments end ([#2488](https://github.com/solana-foundation/solana-developer-platform/pull/2488)) ([fab1371](https://github.com/solana-foundation/solana-developer-platform/commit/fab13719b8fd4581af10c7f93ca19555c48d66b6))
* **web:** drop the % change from Overview's network figures ([#2490](https://github.com/solana-foundation/solana-developer-platform/pull/2490)) ([86f06e6](https://github.com/solana-foundation/solana-developer-platform/commit/86f06e6c384675282878f5967a9b442b9cc5b447))
* **api:** refuse to boot without a managed RPC endpoint per cluster ([#2487](https://github.com/solana-foundation/solana-developer-platform/pull/2487)) ([0e3c905](https://github.com/solana-foundation/solana-developer-platform/commit/0e3c905854d5ab4d3b0e31b240178592d4b2d1ea))
* **payments:** save each recurring step's expiry on its attempt row ([#2452](https://github.com/solana-foundation/solana-developer-platform/pull/2452)) ([6f358e9](https://github.com/solana-foundation/solana-developer-platform/commit/6f358e92f93cf7888d5a13a426ba6a8fa2d37417))
* **payments:** the Fee Payer reads the cluster scope; Kora only, sponsored sends on the pool ([#2438](https://github.com/solana-foundation/solana-developer-platform/pull/2438)) ([cf4e5aa](https://github.com/solana-foundation/solana-developer-platform/commit/cf4e5aa2f807a6b304b296ec2a89f09d5fe21f9d))
* **web:** run the API playground on the dashboard session ([#2433](https://github.com/solana-foundation/solana-developer-platform/pull/2433)) ([fbfa795](https://github.com/solana-foundation/solana-developer-platform/commit/fbfa79506f0e8d313617d021fdb60ad9c4e72fa7))
* **custody:** dashboard-only devnet faucet replaces the RPC relay (HOO-2168) ([#2420](https://github.com/solana-foundation/solana-developer-platform/pull/2420)) ([f356efc](https://github.com/solana-foundation/solana-developer-platform/commit/f356efced6b88056c78db65ea22c5e5e89ecfa18))
* **api:** sweep ramp transfer statuses and expire abandoned checkouts ([#2425](https://github.com/solana-foundation/solana-developer-platform/pull/2425)) ([c5a7374](https://github.com/solana-foundation/solana-developer-platform/commit/c5a73747612956c68151b3f273d9ab53e8b298a0))
* **api:** a key's wallet scope applies wherever SDP signs ([#2397](https://github.com/solana-foundation/solana-developer-platform/pull/2397)) ([118d930](https://github.com/solana-foundation/solana-developer-platform/commit/118d9303c96bc63af1f2885c5d0dc40531e5a89c))
* **api:** API keys hold explicit module grants instead of roles ([#2395](https://github.com/solana-foundation/solana-developer-platform/pull/2395)) ([c419647](https://github.com/solana-foundation/solana-developer-platform/commit/c419647dd3eb6653899a3bb1f55927b7d135b744))
* **api:** authorize every API-key request from its live row; keys can't manage keys ([#2393](https://github.com/solana-foundation/solana-developer-platform/pull/2393)) ([7916af1](https://github.com/solana-foundation/solana-developer-platform/commit/7916af16adfdae19cbbd25deb45f4cc0acef58d6))
* **payments:** add fetchTransferStatus to the ramp provider contract ([#2424](https://github.com/solana-foundation/solana-developer-platform/pull/2424)) ([ab547bd](https://github.com/solana-foundation/solana-developer-platform/commit/ab547bdf15d09f096741519ea5331a9c3aff670e))
* **issuance:** [10/11] redesign the Issuance list, draft flow and token page ([#2175](https://github.com/solana-foundation/solana-developer-platform/pull/2175)) ([8ab985c](https://github.com/solana-foundation/solana-developer-platform/commit/8ab985c11a7c14a5dab0b7be3e50adae9eb5dd29))

### Bug Fixes

* **env:** drop keys nothing reads from the configurator and local compose ([#2786](https://github.com/solana-foundation/solana-developer-platform/pull/2786)) ([7289e3d](https://github.com/solana-foundation/solana-developer-platform/commit/7289e3df771cdcfc1f40a67025fb20937ea6e4e0))
* **docs:** match the ramps OpenAPI and the env configurator to the API ([#2783](https://github.com/solana-foundation/solana-developer-platform/pull/2783)) ([f00f266](https://github.com/solana-foundation/solana-developer-platform/commit/f00f266e39f0cd8d730f00426be896e8af605950))
* **api:** project path scope and listing use the header's membership rule ([#2808](https://github.com/solana-foundation/solana-developer-platform/pull/2808)) ([2a1297c](https://github.com/solana-foundation/solana-developer-platform/commit/2a1297ccd4e1b158c07f25c60463d7af3c931f32))
* **web:** shallow tab switches update Next's copy of the URL ([#2738](https://github.com/solana-foundation/solana-developer-platform/pull/2738)) ([2afb2ee](https://github.com/solana-foundation/solana-developer-platform/commit/2afb2ee9e5d4998f1706f15e4ed1788c6fcec651))
* **api:** verify Privy credentials before storing them ([#2798](https://github.com/solana-foundation/solana-developer-platform/pull/2798)) ([ceb5909](https://github.com/solana-foundation/solana-developer-platform/commit/ceb5909b47b10eb55b69ee02fcff7aa3640391f8))
* **web:** drop the dashboard's localStorage cache that broke hydration ([#2797](https://github.com/solana-foundation/solana-developer-platform/pull/2797)) ([47325ff](https://github.com/solana-foundation/solana-developer-platform/commit/47325ff0bdf1657bef2a484eb5a48cd62da29990))
* **web:** draw the reset-password checkbox as a checkbox ([#2793](https://github.com/solana-foundation/solana-developer-platform/pull/2793)) ([77c8cf2](https://github.com/solana-foundation/solana-developer-platform/commit/77c8cf20e3439d97bfac04a5700e6cb3dd693a2e))
* **api:** fail an invitation whose Clerk step throws ([#2774](https://github.com/solana-foundation/solana-developer-platform/pull/2774)) ([b4e6fe7](https://github.com/solana-foundation/solana-developer-platform/commit/b4e6fe762a5c55da3db61d4b042570d4cc459a95))
* **web:** render dashboard dates in the viewer's time zone ([#2777](https://github.com/solana-foundation/solana-developer-platform/pull/2777)) ([84585b6](https://github.com/solana-foundation/solana-developer-platform/commit/84585b66af5878e6310f0ec6cb8949c6bb91fda7))
* **api:** derive the OpenAPI error code enum from ErrorCode ([#2788](https://github.com/solana-foundation/solana-developer-platform/pull/2788)) ([3a4a878](https://github.com/solana-foundation/solana-developer-platform/commit/3a4a8786b9a8bff33fcdf2cbf6d195a1ef43a12d))
* **api:** list only the channel's custody providers in public docs ([#2784](https://github.com/solana-foundation/solana-developer-platform/pull/2784)) ([71565b8](https://github.com/solana-foundation/solana-developer-platform/commit/71565b83df31baa1599c47d7c01ea8f6d207a7d0))
* **api:** name a suspended organization instead of blaming the key ([#2772](https://github.com/solana-foundation/solana-developer-platform/pull/2772)) ([3a7aa16](https://github.com/solana-foundation/solana-developer-platform/commit/3a7aa1680d5d3d92c31146f5f1a3142a873e0078))
* **payments:** say what to do when a schedule's recipient is archived ([#2773](https://github.com/solana-foundation/solana-developer-platform/pull/2773)) ([4aa92c0](https://github.com/solana-foundation/solana-developer-platform/commit/4aa92c08ac64bdc9811d1753fb4bc13d323b0e2f))
* **docs:** make search, the sitemap, 404s and tab links work ([#2756](https://github.com/solana-foundation/solana-developer-platform/pull/2756)) ([758894f](https://github.com/solana-foundation/solana-developer-platform/commit/758894f5fd2f3d1f99b8ccc4d2167baf19d61307))
* **web:** show Copied on the request's Copy link, not in a toast ([#2755](https://github.com/solana-foundation/solana-developer-platform/pull/2755)) ([a062673](https://github.com/solana-foundation/solana-developer-platform/commit/a062673d071f8550ae80710242a05c6dd6bf7946))
* **wallets:** publish only a channel's custody providers; refuse Managed wallets as documented ([#2771](https://github.com/solana-foundation/solana-developer-platform/pull/2771)) ([6ba31f7](https://github.com/solana-foundation/solana-developer-platform/commit/6ba31f7378976a8400d251cca261290b71923943))
* **web:** forget a stale org switch; share the Clerk test stub ([#2768](https://github.com/solana-foundation/solana-developer-platform/pull/2768)) ([f38b340](https://github.com/solana-foundation/solana-developer-platform/commit/f38b3405635ce7d46d21b75379a66ee6465853b7))
* **api:** pin the Swagger UI assets and keep webhook refusal reasons in the log (PRO-2389) ([#2767](https://github.com/solana-foundation/solana-developer-platform/pull/2767)) ([f86d80c](https://github.com/solana-foundation/solana-developer-platform/commit/f86d80cd26ef038c9e88d180a3215881d7ef0d6a))
* **web:** keep the organization a page renders on reload ([#2758](https://github.com/solana-foundation/solana-developer-platform/pull/2758)) ([97dfab5](https://github.com/solana-foundation/solana-developer-platform/commit/97dfab592dd34cce0c901d6d78fb9a931c1d9063))
* **web:** name a payment request's canceler, hide dead pay links, 404 unknown pay links ([#2759](https://github.com/solana-foundation/solana-developer-platform/pull/2759)) ([f741040](https://github.com/solana-foundation/solana-developer-platform/commit/f74104044dfc0b4596738788e00e8df46f6ea9ff))
* **api:** answer 409 for a duplicate counterparty account address ([#2763](https://github.com/solana-foundation/solana-developer-platform/pull/2763)) ([941f8e4](https://github.com/solana-foundation/solana-developer-platform/commit/941f8e4d52bfc1467b3c10d5afc20dd7fed86963))
* **members:** explain expired invitations and re-invite Clerk members cleanly ([#2753](https://github.com/solana-foundation/solana-developer-platform/pull/2753)) ([fb9b27a](https://github.com/solana-foundation/solana-developer-platform/commit/fb9b27aaa1573ee8b12b244fb0874be62cc0594e))
* **web:** isolate dashboard sessions and clear logout caches ([#2754](https://github.com/solana-foundation/solana-developer-platform/pull/2754)) ([e1d8e85](https://github.com/solana-foundation/solana-developer-platform/commit/e1d8e85150b9db1ddfca111aea9b7b2c73869e23))
* **api:** one release-channel 403 and no fee on sponsored transfers ([#2749](https://github.com/solana-foundation/solana-developer-platform/pull/2749)) ([47959ff](https://github.com/solana-foundation/solana-developer-platform/commit/47959ff9e9f0f4f2adc9601febfbe45b4e50481e))
* **payments:** answer and record a short source wallet as 400 TRANSACTION_FAILED ([#2750](https://github.com/solana-foundation/solana-developer-platform/pull/2750)) ([fafa733](https://github.com/solana-foundation/solana-developer-platform/commit/fafa7335b3c9d731352757c7bcf1fda2b238e635))
* **web:** switch to the organization a Project URL belongs to ([#2747](https://github.com/solana-foundation/solana-developer-platform/pull/2747)) ([f7fe999](https://github.com/solana-foundation/solana-developer-platform/commit/f7fe9992b3e2da72b2c1c052c3569e3832fd68f2))
* **web:** keep locked dashboard pages above a phone's browser toolbar ([#2751](https://github.com/solana-foundation/solana-developer-platform/pull/2751)) ([b3c9727](https://github.com/solana-foundation/solana-developer-platform/commit/b3c9727b5f769a17dc5edf89d592064fd3cff5d9))
* **payments:** enforce ramp channel boundaries for transfers ([#2745](https://github.com/solana-foundation/solana-developer-platform/pull/2745)) ([ca19e45](https://github.com/solana-foundation/solana-developer-platform/commit/ca19e4518cdac9432bc0ac8b7b5fe39ceccfd1ea))
* **web:** show sf_ keys in the homepage API sample ([#2743](https://github.com/solana-foundation/solana-developer-platform/pull/2743)) ([5b5401c](https://github.com/solana-foundation/solana-developer-platform/commit/5b5401c9e1e9967d5605ccaa091930fdb1fb59b7))
* **custody:** answer Fireblocks policy blocks as CUSTODY_POLICY_REFUSED ([#2744](https://github.com/solana-foundation/solana-developer-platform/pull/2744)) ([e749c11](https://github.com/solana-foundation/solana-developer-platform/commit/e749c11c329cf4bf2f2520a2c6cb908637787897))
* **web:** bring wallet setup in line with the prototype ([#2741](https://github.com/solana-foundation/solana-developer-platform/pull/2741)) ([970193c](https://github.com/solana-foundation/solana-developer-platform/commit/970193cfbebea2f8192af04257607f6124a4adca))
* **web:** match the prototype's wallet, request and contact records ([#2742](https://github.com/solana-foundation/solana-developer-platform/pull/2742)) ([f98aad3](https://github.com/solana-foundation/solana-developer-platform/commit/f98aad33822a7b82523dca8cf0f4846312c116f8))
* **web:** put wallet setup on one screen ([#2727](https://github.com/solana-foundation/solana-developer-platform/pull/2727)) ([a675502](https://github.com/solana-foundation/solana-developer-platform/commit/a6755022f89ecc3b24d440dc145024a30f51b02c))
* **web:** render dashboard pages with the server's Clerk session ([#2705](https://github.com/solana-foundation/solana-developer-platform/pull/2705)) ([9c39e54](https://github.com/solana-foundation/solana-developer-platform/commit/9c39e5425b9f3581b24fbc23da34adb8b1eb98e4))
* **payments:** prove a signed send never landed only when every RPC endpoint agrees ([#2731](https://github.com/solana-foundation/solana-developer-platform/pull/2731)) ([186460c](https://github.com/solana-foundation/solana-developer-platform/commit/186460ca5ca765d6e79019a8a9abc8e489fe1649))
* **custody:** refuse a Connection signer after its credential changes ([#2728](https://github.com/solana-foundation/solana-developer-platform/pull/2728)) ([ca02d5f](https://github.com/solana-foundation/solana-developer-platform/commit/ca02d5f1b974a6f399c766422aac58706673fac2))
* **redaction:** parse and decode strings before redacting credentials ([#2724](https://github.com/solana-foundation/solana-developer-platform/pull/2724)) ([0f085f6](https://github.com/solana-foundation/solana-developer-platform/commit/0f085f66ae159d7368658f676b0174e5807a3fed))
* **api:** renumber the transfer audit-intent migration to 0210 ([#2729](https://github.com/solana-foundation/solana-developer-platform/pull/2729)) ([5b91c2f](https://github.com/solana-foundation/solana-developer-platform/commit/5b91c2f7567a3250bbc670ab0811292ad5c06fad))
* **payments:** stop collections to archived counterparties ([#2721](https://github.com/solana-foundation/solana-developer-platform/pull/2721)) ([b7cf3be](https://github.com/solana-foundation/solana-developer-platform/commit/b7cf3bee4083b582ee82b69518640da3a1521d89))
* **payments:** close a transfer's audit intent when the tracker settles it ([#2720](https://github.com/solana-foundation/solana-developer-platform/pull/2720)) ([aa21cb2](https://github.com/solana-foundation/solana-developer-platform/commit/aa21cb2d9502e2807d254787b7a925512c022025))
* **payments:** serve and sign pay-link claims only while the request awaits payment ([#2723](https://github.com/solana-foundation/solana-developer-platform/pull/2723)) ([8e482dd](https://github.com/solana-foundation/solana-developer-platform/commit/8e482dd490a0d1587519cf28361c1cfe47331eb9))
* **web:** hold the batch wizard after a send it could not confirm ([#2722](https://github.com/solana-foundation/solana-developer-platform/pull/2722)) ([d9f6dfb](https://github.com/solana-foundation/solana-developer-platform/commit/d9f6dfbf11ea7ba681b180cd6db7c492e279f262))
* **web:** send private, no-store from every dashboard API route ([#2718](https://github.com/solana-foundation/solana-developer-platform/pull/2718)) ([6526cf3](https://github.com/solana-foundation/solana-developer-platform/commit/6526cf3a691cdb33dde675eb29caa7de938be6e8))
* **sponsorship:** rebuild the budget window under the system identity ([#2719](https://github.com/solana-foundation/solana-developer-platform/pull/2719)) ([8c93b7c](https://github.com/solana-foundation/solana-developer-platform/commit/8c93b7c3d6f73387aab028f7f8e94dad199a0fb6))
* **recurring:** fence stale runs with a lease and keep saved collection sends ([#2536](https://github.com/solana-foundation/solana-developer-platform/pull/2536)) ([6b031c6](https://github.com/solana-foundation/solana-developer-platform/commit/6b031c636ee6637e4474b90a5cd5f670fb5fd81f))
* **web:** spin pending buttons in place in the non-stable modules ([#2717](https://github.com/solana-foundation/solana-developer-platform/pull/2717)) ([c84bf33](https://github.com/solana-foundation/solana-developer-platform/commit/c84bf337026da3c4a9f9974bdd8c4ad5099f7308))
* **web:** spin pending buttons in place and ease dialogs and steps in ([#2715](https://github.com/solana-foundation/solana-developer-platform/pull/2715)) ([758fe5b](https://github.com/solana-foundation/solana-developer-platform/commit/758fe5b019d9b0dac44fae30c01ed028376767ec))
* **web:** keep the dashboard still across navigations and 404s ([#2710](https://github.com/solana-foundation/solana-developer-platform/pull/2710)) ([c5dcf78](https://github.com/solana-foundation/solana-developer-platform/commit/c5dcf780008ba9f0be78a1d9d3d9fd9a76104d38))
* **web:** show send outcomes and paid requests without a reload ([#2703](https://github.com/solana-foundation/solana-developer-platform/pull/2703)) ([34892d0](https://github.com/solana-foundation/solana-developer-platform/commit/34892d02ec44c986115a6559767e211ef4aa6eb1))
* **web:** honest balance totals and today's volume ([#2702](https://github.com/solana-foundation/solana-developer-platform/pull/2702)) ([46f283b](https://github.com/solana-foundation/solana-developer-platform/commit/46f283b97bf3b9d406606c1e9426f7ceb128d94e))
* **web:** bundle Clerk UI at a pinned version ([#2704](https://github.com/solana-foundation/solana-developer-platform/pull/2704)) ([be3591f](https://github.com/solana-foundation/solana-developer-platform/commit/be3591fe8624aabbbca37a5b8dcc7ef0138862c7))
* **web:** hide modules the deployment does not run ([#2700](https://github.com/solana-foundation/solana-developer-platform/pull/2700)) ([94080a3](https://github.com/solana-foundation/solana-developer-platform/commit/94080a3a145d5461c674593efef2863e8156f944))
* close audit findings — Fireblocks body logging, cron SSRF guard, redaction gaps ([#2545](https://github.com/solana-foundation/solana-developer-platform/pull/2545)) ([d4d01ce](https://github.com/solana-foundation/solana-developer-platform/commit/d4d01ce1ac001aed83d471585fcfcf89e5618ce8))
* **api:** close Redis when the movement-control script exits ([#2696](https://github.com/solana-foundation/solana-developer-platform/pull/2696)) ([2d10e42](https://github.com/solana-foundation/solana-developer-platform/commit/2d10e426a266211383288734f21d4b5688f6b8ff))
* **api:** close Redis when the sponsorship-budget script exits ([#2695](https://github.com/solana-foundation/solana-developer-platform/pull/2695)) ([1566aef](https://github.com/solana-foundation/solana-developer-platform/commit/1566aeffa32321b75e7d94a302c4ee28ac4fdfcd))
* **api:** stop creating and reading Clerk org:admin roles ([#2691](https://github.com/solana-foundation/solana-developer-platform/pull/2691)) ([2c0b394](https://github.com/solana-foundation/solana-developer-platform/commit/2c0b39489f48f69df929657bef4abe3c7907857a))
* **custody:** clarify Privy policy refusal errors ([#2665](https://github.com/solana-foundation/solana-developer-platform/pull/2665)) ([68ad8e3](https://github.com/solana-foundation/solana-developer-platform/commit/68ad8e30349afd31f9bd1f13e956d59328f9fa9d))
* **payments:** record batch chunks in the audit ledger ([#2654](https://github.com/solana-foundation/solana-developer-platform/pull/2654)) ([4ec4eb2](https://github.com/solana-foundation/solana-developer-platform/commit/4ec4eb21daf94b850d583abd5645bd4e31e3591d))
* **api:** stop writing invitations.token_hash ([#2653](https://github.com/solana-foundation/solana-developer-platform/pull/2653)) ([c3d1e55](https://github.com/solana-foundation/solana-developer-platform/commit/c3d1e55e26b751211360c732af71f1e82c4aab07))
* **api:** accept production Clerk sessions only from the dashboard origin ([#2656](https://github.com/solana-foundation/solana-developer-platform/pull/2656)) ([381f2c8](https://github.com/solana-foundation/solana-developer-platform/commit/381f2c82b26fe3ab34add2d85737b7f4f901346f))
* **payments:** refuse a reused transfer batch externalId ([#2602](https://github.com/solana-foundation/solana-developer-platform/pull/2602)) ([2abbd3b](https://github.com/solana-foundation/solana-developer-platform/commit/2abbd3b0d72ab166e2d03007e9afccaa038e0614))
* **api:** fail over bad RPC providers and answer RPC outages with one 503 ([#2645](https://github.com/solana-foundation/solana-developer-platform/pull/2645)) ([8798bdd](https://github.com/solana-foundation/solana-developer-platform/commit/8798bdd2a87871b88ad52344300bf035ca2df356))
* **payments:** pack batch chunks under Kora's rent cap ([#2640](https://github.com/solana-foundation/solana-developer-platform/pull/2640)) ([fce9d49](https://github.com/solana-foundation/solana-developer-platform/commit/fce9d49a9f2797e4016ed813ef14ff9e01e18d1b))
* **api:** harden Kora sponsorship config and /pay signing ([#2642](https://github.com/solana-foundation/solana-developer-platform/pull/2642)) ([3297d28](https://github.com/solana-foundation/solana-developer-platform/commit/3297d28215e8e59caa03da5d1ffc0d4930b16d55))
* **payments:** accept v1 transaction reads ([#2638](https://github.com/solana-foundation/solana-developer-platform/pull/2638)) ([f5b6feb](https://github.com/solana-foundation/solana-developer-platform/commit/f5b6febe9f70fb083ce23c1860648f3134e2c937))
* **api:** drop compliance from provider availability on stable ([#2631](https://github.com/solana-foundation/solana-developer-platform/pull/2631)) ([7dc88ce](https://github.com/solana-foundation/solana-developer-platform/commit/7dc88cef90b992e2903094dc9a7750cb4adcd55b))
* **payments:** settle never-landed verdicts only on lag-proof history ([#2600](https://github.com/solana-foundation/solana-developer-platform/pull/2600)) ([ce87c47](https://github.com/solana-foundation/solana-developer-platform/commit/ce87c476fdc2b3c55c3c5d5017263fa636e8d890))
* **earn:** correct receipts, fee copy and Kora refusals from devnet audit ([#2593](https://github.com/solana-foundation/solana-developer-platform/pull/2593)) ([18bdab9](https://github.com/solana-foundation/solana-developer-platform/commit/18bdab974147771e6f9656b3f1c5aed4bc107f45))
* **api:** rate-limit /pay as anonymous whatever the caller sends ([#2596](https://github.com/solana-foundation/solana-developer-platform/pull/2596)) ([2b68c85](https://github.com/solana-foundation/solana-developer-platform/commit/2b68c85a824a622b53fb5e8e2bb3ee62700cd814))
* **payments:** refuse SOL sends the chain rejects for rent ([#2607](https://github.com/solana-foundation/solana-developer-platform/pull/2607)) ([fef3c7a](https://github.com/solana-foundation/solana-developer-platform/commit/fef3c7ac447695e54677dbbd74f8522e0ae6be99))
* **payments:** stop returning signed transaction bytes on batch reads ([#2592](https://github.com/solana-foundation/solana-developer-platform/pull/2592)) ([0e1e26c](https://github.com/solana-foundation/solana-developer-platform/commit/0e1e26cd904238b72584947fc2092d9ee84e5a9f))
* **payments:** apply API-key wallet scope to every recurring payment write ([#2591](https://github.com/solana-foundation/solana-developer-platform/pull/2591)) ([9aef18f](https://github.com/solana-foundation/solana-developer-platform/commit/9aef18f8550a0c942dec36271127b2335d4cb6fa))
* **docs:** derive API families from OpenAPI and fix dead agent links ([#2588](https://github.com/solana-foundation/solana-developer-platform/pull/2588)) ([dbcf553](https://github.com/solana-foundation/solana-developer-platform/commit/dbcf5537ecadf5241d4290557ecaf26f17fbc03c))
* **wallets:** center the create wallet action in the empty wallets state ([#2577](https://github.com/solana-foundation/solana-developer-platform/pull/2577)) ([4563df0](https://github.com/solana-foundation/solana-developer-platform/commit/4563df09c6a09332954a4f9c55f25fd85a398909))
* **api:** let a session whose active Clerk org SDP never linked create an organization ([#2570](https://github.com/solana-foundation/solana-developer-platform/pull/2570)) ([c11f624](https://github.com/solana-foundation/solana-developer-platform/commit/c11f62473d4a3de0fdae7827560c662bcec05717))
* **payments:** show not found for a missing recurring payment ([#2571](https://github.com/solana-foundation/solana-developer-platform/pull/2571)) ([389a0dc](https://github.com/solana-foundation/solana-developer-platform/commit/389a0dc017d853f7acfba87cdd67c8fda2ef9a7a))
* **api:** land the membership breaking migrations again ([#2565](https://github.com/solana-foundation/solana-developer-platform/pull/2565)) ([e4c79f0](https://github.com/solana-foundation/solana-developer-platform/commit/e4c79f087a725b449219f90896ecb2ade7c89e0a))
* **api:** hold back the membership breaking migrations until prod serves their code ([#2564](https://github.com/solana-foundation/solana-developer-platform/pull/2564)) ([5e03d48](https://github.com/solana-foundation/solana-developer-platform/commit/5e03d487deb10593133827ec21a0b911ad9ba65b))
* **web:** pass SDP roles in the release-channel render tests ([#2563](https://github.com/solana-foundation/solana-developer-platform/pull/2563)) ([59b21d3](https://github.com/solana-foundation/solana-developer-platform/commit/59b21d302d5caf916c39894b3ce2552bd54c44b8))
* **api:** renumber colliding migrations and pass an SDP role in the Fireblocks test ([#2551](https://github.com/solana-foundation/solana-developer-platform/pull/2551)) ([0d84d57](https://github.com/solana-foundation/solana-developer-platform/commit/0d84d57953ccfb7f3236f9b5e1568876c97a47f7))
* **api:** stop returning Clerk invitation accept links from the member directory ([#2531](https://github.com/solana-foundation/solana-developer-platform/pull/2531)) ([267ae22](https://github.com/solana-foundation/solana-developer-platform/commit/267ae22cca74fe1a2127c53e531593e66806c35f))
* **api:** onboarding status reads the SDP role and refuses stale sessions ([#2502](https://github.com/solana-foundation/solana-developer-platform/pull/2502)) ([89bd94a](https://github.com/solana-foundation/solana-developer-platform/commit/89bd94a35a7e0faf66ed7dbf3da5cd84c5eb160e))
* **earn:** replay deposits before admission, cancel needs earn.manage ([#2533](https://github.com/solana-foundation/solana-developer-platform/pull/2533)) ([0dcc30d](https://github.com/solana-foundation/solana-developer-platform/commit/0dcc30d0df7a46b4022caae257dc47a868640f17))
* **security:** guard private-channels runtime egress, harden logo URL… ([#2523](https://github.com/solana-foundation/solana-developer-platform/pull/2523)) ([c31124c](https://github.com/solana-foundation/solana-developer-platform/commit/c31124c302daa3ec9b2fef479a3447a2d513724e))
* **earn:** call the declared request read in the generated queued-withdrawal poll ([#2546](https://github.com/solana-foundation/solana-developer-platform/pull/2546)) ([5465972](https://github.com/solana-foundation/solana-developer-platform/commit/54659725ab7ead5b416549ada5c2470dfee6b8dc))
* **wallets:** backfill legacy wallet purposes to transfer ([#2543](https://github.com/solana-foundation/solana-developer-platform/pull/2543)) ([737c49c](https://github.com/solana-foundation/solana-developer-platform/commit/737c49c57c61a38dcae384a251258670d21fce96))
* **earn:** read and send through each cluster's managed RPC pool ([#2535](https://github.com/solana-foundation/solana-developer-platform/pull/2535)) ([5211234](https://github.com/solana-foundation/solana-developer-platform/commit/521123480f8ecacb88e3e9e8ce18f9fc92587e43))
* **api:** refuse to boot, or hash an API key, without API_KEY_PEPPER ([#2495](https://github.com/solana-foundation/solana-developer-platform/pull/2495)) ([788633a](https://github.com/solana-foundation/solana-developer-platform/commit/788633ad6aef38c436d766f61894d754b655b208))
* **web:** keep the Overview census still when today's volume loads ([#2534](https://github.com/solana-foundation/solana-developer-platform/pull/2534)) ([6b44eaa](https://github.com/solana-foundation/solana-developer-platform/commit/6b44eaa0bff6a2e4bec6d13f2ab268569524f24d))
* **recurring:** claim updates at their snapshot and keep landed plan terms fixed ([#2519](https://github.com/solana-foundation/solana-developer-platform/pull/2519)) ([b8e4abf](https://github.com/solana-foundation/solana-developer-platform/commit/b8e4abfcb01e35460b41cb91242d81a24aba9d2c))
* **api:** gate account creation, ramp rows and waist admission on current access ([#2518](https://github.com/solana-foundation/solana-developer-platform/pull/2518)) ([7bfd784](https://github.com/solana-foundation/solana-developer-platform/commit/7bfd7847bc707b724dde46dbfabc538c5d3519e1))
* **payments:** a retry that only re-spells a payment never pays twice ([#2517](https://github.com/solana-foundation/solana-developer-platform/pull/2517)) ([119756a](https://github.com/solana-foundation/solana-developer-platform/commit/119756aaba8499e4e993aaabc41a4e04c08eb8d2))
* **payments:** report single transfers at finalized and answer from the current row ([#2499](https://github.com/solana-foundation/solana-developer-platform/pull/2499)) ([bdfd4a3](https://github.com/solana-foundation/solana-developer-platform/commit/bdfd4a37c9fe029af737b414c0454a780e6e4cf4))
* **sponsorship:** reserve Kora's full outflow and audit /pay sponsorship before signing ([#2511](https://github.com/solana-foundation/solana-developer-platform/pull/2511)) ([f6a5f96](https://github.com/solana-foundation/solana-developer-platform/commit/f6a5f9619857d6b8eea72c699fedf0f0239e48f4))
* **sponsorship:** release reservations that provably never landed ([#2508](https://github.com/solana-foundation/solana-developer-platform/pull/2508)) ([b2299c2](https://github.com/solana-foundation/solana-developer-platform/commit/b2299c281f265a26bd506a548d4af9686aa73597))
* **payments:** validate and settle exact payment amounts (APE-853) ([#2473](https://github.com/solana-foundation/solana-developer-platform/pull/2473)) ([bdf0e27](https://github.com/solana-foundation/solana-developer-platform/commit/bdf0e27c7586c77050132e82a0f9b4f88a22e04e))
* **payments:** reject lossy mint conversions and enforce exact u64 amounts ([#2453](https://github.com/solana-foundation/solana-developer-platform/pull/2453)) ([c9b205f](https://github.com/solana-foundation/solana-developer-platform/commit/c9b205fef63920d6789369b7fffcb54897e4c879))
* **wallets:** backfill legacy wallet purposes to transfer ([#2478](https://github.com/solana-foundation/solana-developer-platform/pull/2478)) ([6511e53](https://github.com/solana-foundation/solana-developer-platform/commit/6511e53bd693ad07a2d77fc77319a1523651af84))
* **payments:** enforce transfer wallet purpose ([#2477](https://github.com/solana-foundation/solana-developer-platform/pull/2477)) ([a35adfc](https://github.com/solana-foundation/solana-developer-platform/commit/a35adfc42ecb2393624f67ab1cb9ea9b4a8128f7))
* **sponsorship:** release the reservation when the start marker write fails ([#2500](https://github.com/solana-foundation/solana-developer-platform/pull/2500)) ([900ae90](https://github.com/solana-foundation/solana-developer-platform/commit/900ae906dc13abc3ed7ee4829da347df4c82291f))
* **sponsorship:** settle only finalized transactions that match the reservation ([#2498](https://github.com/solana-foundation/solana-developer-platform/pull/2498)) ([d9b41a0](https://github.com/solana-foundation/solana-developer-platform/commit/d9b41a09bf3443b0df614ebedaf8b7a23c878953))
* **payments:** keep each observed transfer instruction as its own row ([#2497](https://github.com/solana-foundation/solana-developer-platform/pull/2497)) ([1e149ca](https://github.com/solana-foundation/solana-developer-platform/commit/1e149cab058498f3714dfdfd6a81aed8398ad787))
* **logging:** redact pay-link bearer tokens (APE-851) ([#2481](https://github.com/solana-foundation/solana-developer-platform/pull/2481)) ([8d7d437](https://github.com/solana-foundation/solana-developer-platform/commit/8d7d437cd5a66029e627736e94c4d8bcc650d3d6))
* **security:** retire the eMudhra TLS preload for Node 24.22.1's native fix ([#2489](https://github.com/solana-foundation/solana-developer-platform/pull/2489)) ([6718e51](https://github.com/solana-foundation/solana-developer-platform/commit/6718e51f93a3219e5c99b62cfdc5f2514b33eeaa))
* **web:** make ramp quotes, the review and payment lists read true ([#2447](https://github.com/solana-foundation/solana-developer-platform/pull/2447)) ([dcbff6b](https://github.com/solana-foundation/solana-developer-platform/commit/dcbff6b7e192df7eab315dfd534aeee15e2d4bab))
* **web:** make the off-ramp's last step and open sales actionable ([#2446](https://github.com/solana-foundation/solana-developer-platform/pull/2446)) ([73390f0](https://github.com/solana-foundation/solana-developer-platform/commit/73390f007b2ab77c84ab0a6bccbad0bc06de85ae))
* **payments:** recurring step recovery proves a saved send expired before sending it again ([#2472](https://github.com/solana-foundation/solana-developer-platform/pull/2472)) ([5e02205](https://github.com/solana-foundation/solana-developer-platform/commit/5e022056c76bc4625cacb8fbe54e65f2d386e83b))
* **web:** read each ramp's status from its whole transfer ([#2445](https://github.com/solana-foundation/solana-developer-platform/pull/2445)) ([49a66f7](https://github.com/solana-foundation/solana-developer-platform/commit/49a66f733add597738515624db0a3d126409d79d))
* **payments:** fence unstarted submission expiry (APE-656) ([#2484](https://github.com/solana-foundation/solana-developer-platform/pull/2484)) ([c700404](https://github.com/solana-foundation/solana-developer-platform/commit/c7004042692bf26c8281bd5a5018b1b18a670b68))
* **payments:** fence unsigned transfer timeouts (APE-768) ([#2483](https://github.com/solana-foundation/solana-developer-platform/pull/2483)) ([1221450](https://github.com/solana-foundation/solana-developer-platform/commit/12214502e52180d6f1821f175c0da616adafd9b1))
* **payments:** stop addressing payment requests to a counterparty ([#2476](https://github.com/solana-foundation/solana-developer-platform/pull/2476)) ([c61d42a](https://github.com/solana-foundation/solana-developer-platform/commit/c61d42a580415b9a46d63c211d34e9c7b1273a5a))
* **payments:** reject sponsor-funded pay-link payments (APE-606) ([#2482](https://github.com/solana-foundation/solana-developer-platform/pull/2482)) ([11dd99b](https://github.com/solana-foundation/solana-developer-platform/commit/11dd99b2404c2ec6e8edb8eb702a84313a1b3c82))
* **web:** one deposit skeleton for the route and the panel, in the page's own column ([#2471](https://github.com/solana-foundation/solana-developer-platform/pull/2471)) ([a2d4f70](https://github.com/solana-foundation/solana-developer-platform/commit/a2d4f70e7aa93d2c49439114e96ad4f30863776e))
* **ramps:** keep ramp rows true to the provider and the chain ([#2444](https://github.com/solana-foundation/solana-developer-platform/pull/2444)) ([02185b0](https://github.com/solana-foundation/solana-developer-platform/commit/02185b03804e5b71f55eb8c0a07baf966046bcd0))
* **security:** distrust compromised eMudhra CA paths in Node ([#2465](https://github.com/solana-foundation/solana-developer-platform/pull/2465)) ([7c468ea](https://github.com/solana-foundation/solana-developer-platform/commit/7c468ead2a3b52a3bc7d911bff711f052d57cf3d))
* **api:** require an explicit proxy-trust assertion for client IPs (APE-810) ([#2442](https://github.com/solana-foundation/solana-developer-platform/pull/2442)) ([7ab83b8](https://github.com/solana-foundation/solana-developer-platform/commit/7ab83b8e9c4ec7b3342f1462ad5a39e0ef8ea9d2))
* **wallets:** price balances only from Jupiter, and only on mainnet ([#2437](https://github.com/solana-foundation/solana-developer-platform/pull/2437)) ([ea94a44](https://github.com/solana-foundation/solana-developer-platform/commit/ea94a44cf83a44db52eaaeb989e2e630d32323d2))
* **payments:** refuse an out-of-scope recurring cancel before claiming it ([#2435](https://github.com/solana-foundation/solana-developer-platform/pull/2435)) ([2cacaaa](https://github.com/solana-foundation/solana-developer-platform/commit/2cacaaa50d70a947e29dfd2d0dc75525965613a3))
* **api:** one refusal shape for API-key denials, and an inventory of early wallet-scope refusals ([#2434](https://github.com/solana-foundation/solana-developer-platform/pull/2434)) ([7530c5b](https://github.com/solana-foundation/solana-developer-platform/commit/7530c5b89abc3cebc85d8a0edd51d6f1a566983d))
* **web:** bind the API-key flash to its auth scope and redact the docs key screenshot ([#2432](https://github.com/solana-foundation/solana-developer-platform/pull/2432)) ([639d6ce](https://github.com/solana-foundation/solana-developer-platform/commit/639d6ceeeda129d49ddb8f66321e956356dcf2f6))
* **ramps:** refuse an underfunded off-ramp deposit before claiming it ([#2427](https://github.com/solana-foundation/solana-developer-platform/pull/2427)) ([bef7b68](https://github.com/solana-foundation/solana-developer-platform/commit/bef7b68b5f9d588b4b727bca23a25edbe6cd9d84))
* **db:** give the ramp poll migrations their own numbers (0145-0147) ([#2431](https://github.com/solana-foundation/solana-developer-platform/pull/2431)) ([5817b96](https://github.com/solana-foundation/solana-developer-platform/commit/5817b96f75f2f6428c55410e042f545f7e263d89))
* **ramps:** refuse on-ramp delivery proof older than the transfer ([#2426](https://github.com/solana-foundation/solana-developer-platform/pull/2426)) ([b73ce95](https://github.com/solana-foundation/solana-developer-platform/commit/b73ce954d5f5fdb9922bef9f925429cb7f1e6f87))
* **ramp-support:** guard the rail refresh and fix its PR step ([#2423](https://github.com/solana-foundation/solana-developer-platform/pull/2423)) ([25ea436](https://github.com/solana-foundation/solana-developer-platform/commit/25ea436e1d9ea0e3584351458a1622981543b088))
* **ramps:** verify settlement before completion (HOO-2039) ([#2422](https://github.com/solana-foundation/solana-developer-platform/pull/2422)) ([bcb972b](https://github.com/solana-foundation/solana-developer-platform/commit/bcb972bbe177417fb5bd247eb9ddfdb37b8d44c4))
* **web:** send an Idempotency-Key on ramp quote POSTs ([#2421](https://github.com/solana-foundation/solana-developer-platform/pull/2421)) ([050604d](https://github.com/solana-foundation/solana-developer-platform/commit/050604d4502ff747291639fb5b00223eb456a7d9))
* guard MoonPay settlement correlation and ordering ([#2415](https://github.com/solana-foundation/solana-developer-platform/pull/2415)) ([dd0eae2](https://github.com/solana-foundation/solana-developer-platform/commit/dd0eae2a46ab08fe1d69bf3b8df8e8a33441329d))
* **compliance:** restrict module to experimental deployments ([#2418](https://github.com/solana-foundation/solana-developer-platform/pull/2418)) ([6440e08](https://github.com/solana-foundation/solana-developer-platform/commit/6440e082e5792f2e8f23d7c475713483bfbbeb7a))
* **payments:** resumed recurring attempts read the chain before sending a step again (HOO-2044) ([#2400](https://github.com/solana-foundation/solana-developer-platform/pull/2400)) ([a58ed90](https://github.com/solana-foundation/solana-developer-platform/commit/a58ed900825e82fce2c989eb2414acc934775c80))
* **wallets:** move every managed custody provider but Privy back to beta ([#2391](https://github.com/solana-foundation/solana-developer-platform/pull/2391)) ([efa2e7b](https://github.com/solana-foundation/solana-developer-platform/commit/efa2e7b832b2632065741ddec61a176e8a1db387))
* **ramps:** guard settlement environment (HOO-2039 PR A) ([#2387](https://github.com/solana-foundation/solana-developer-platform/pull/2387)) ([4d9779f](https://github.com/solana-foundation/solana-developer-platform/commit/4d9779f0039768bf241c6a2244f9026c577a7e5b))
* **payments:** keep money keys while processing, canonical batch options, bounded audit Redis (HOO-1918 follow-ups) ([#2385](https://github.com/solana-foundation/solana-developer-platform/pull/2385)) ([690ed99](https://github.com/solana-foundation/solana-developer-platform/commit/690ed994acf8d727a1db427427ca8e154b85753b))
* **payments:** enable mainnet fee sponsorship ([#2390](https://github.com/solana-foundation/solana-developer-platform/pull/2390)) ([dae1356](https://github.com/solana-foundation/solana-developer-platform/commit/dae1356a35a936bf19efa35fcae120454fd3b2aa))

### Reverts

* **wallets:** hold the wallet-purpose backfill until #2477 reaches prod ([#2542](https://github.com/solana-foundation/solana-developer-platform/pull/2542)) ([3971a5c](https://github.com/solana-foundation/solana-developer-platform/commit/3971a5cfd5bb534b059d45cc1ffb95fecf8b4132))

### Performance Improvements

* **veda:** read position, deposit and exit accounts once per operation ([#2573](https://github.com/solana-foundation/solana-developer-platform/pull/2573)) ([5054cb9](https://github.com/solana-foundation/solana-developer-platform/commit/5054cb9022a74e2165dedad17ac682798b0afe2e))
* **web:** back off idle Earn polling and batch Kamino allocations ([#2574](https://github.com/solana-foundation/solana-developer-platform/pull/2574)) ([6ebd6d9](https://github.com/solana-foundation/solana-developer-platform/commit/6ebd6d9ea9df6bf69414d29d800112af99a599ad))
* **api:** read the block height only when a payment-request lane has rows ([#2575](https://github.com/solana-foundation/solana-developer-platform/pull/2575)) ([8925518](https://github.com/solana-foundation/solana-developer-platform/commit/892551885439533202baa7ca650413a1dda74bcb))
* **veda:** read each queued-withdrawal account once per operation ([#2572](https://github.com/solana-foundation/solana-developer-platform/pull/2572)) ([1314ef7](https://github.com/solana-foundation/solana-developer-platform/commit/1314ef7308e5ed5d845b899852286eab3fe7d805))
* **web:** read Home's activity and volume in one poll ([#2532](https://github.com/solana-foundation/solana-developer-platform/pull/2532)) ([e3e2b4e](https://github.com/solana-foundation/solana-developer-platform/commit/e3e2b4e7ea3cfb9f48344ba790361cb7a66f8773))
* **api:** cache query plans and answer 503 when the database pool is exhausted ([#2388](https://github.com/solana-foundation/solana-developer-platform/pull/2388)) ([044a4cd](https://github.com/solana-foundation/solana-developer-platform/commit/044a4cd784c985727a566f0c7ab3b08518b9cf6d))

### Documentation

* match the guides to the current API and dashboard ([#2780](https://github.com/solana-foundation/solana-developer-platform/pull/2780)) ([97726ca](https://github.com/solana-foundation/solana-developer-platform/commit/97726ca766ada7d4445d3ed9e87c11e2170a54fc))
* **payments:** document the payment request create, list, get and link routes ([#2748](https://github.com/solana-foundation/solana-developer-platform/pull/2748)) ([df32752](https://github.com/solana-foundation/solana-developer-platform/commit/df32752e2cb21407e7d8071951842f9fc978c0c2))
* drop org_role from the Clerk claim lists ([#2692](https://github.com/solana-foundation/solana-developer-platform/pull/2692)) ([40f4188](https://github.com/solana-foundation/solana-developer-platform/commit/40f4188a89077dbd997b68eb762a391092532c45))
* **docs:** add a mainnet access guide with screenshots ([#2689](https://github.com/solana-foundation/solana-developer-platform/pull/2689)) ([32a696d](https://github.com/solana-foundation/solana-developer-platform/commit/32a696dcf7abe9d66f58775d315c11f41df69f25))
* **sdp-docs:** add active development notice ([#2668](https://github.com/solana-foundation/solana-developer-platform/pull/2668)) ([016b43e](https://github.com/solana-foundation/solana-developer-platform/commit/016b43eeb85d16b8dc936acd3c3b679f1a53d888))
* **skills:** add the sdp-module-alignment skill ([#2617](https://github.com/solana-foundation/solana-developer-platform/pull/2617)) ([6706203](https://github.com/solana-foundation/solana-developer-platform/commit/6706203ec3aed2097079f1a53d3a8bc367336fba))
* **ramps:** say when managed key changes reach each environment ([#2516](https://github.com/solana-foundation/solana-developer-platform/pull/2516)) ([165a4a7](https://github.com/solana-foundation/solana-developer-platform/commit/165a4a7d9933d18068be2950b19541c135e16180))
* **api:** record that data.solana.com answers gzip ([#2486](https://github.com/solana-foundation/solana-developer-platform/pull/2486)) ([068c793](https://github.com/solana-foundation/solana-developer-platform/commit/068c793af99dbd4b32befc590eddb5ca7734546f))
* **ramps:** add a local sandbox testing guide and webhook forwarder ([#2428](https://github.com/solana-foundation/solana-developer-platform/pull/2428)) ([3b8fbaa](https://github.com/solana-foundation/solana-developer-platform/commit/3b8fbaacd83c595fb4af081ee852f705ad8e4b28))

### Refactors

* **web:** custody provider and connection pages on the one design ([#2796](https://github.com/solana-foundation/solana-developer-platform/pull/2796)) ([4ce87cf](https://github.com/solana-foundation/solana-developer-platform/commit/4ce87cf6a7f73496718cce8d2b61158b510d8882))
* **api:** gate Markets, Earn and DvP on the release channel and drop unread env keys ([#2776](https://github.com/solana-foundation/solana-developer-platform/pull/2776)) ([521e501](https://github.com/solana-foundation/solana-developer-platform/commit/521e5010db54c91c9f4061235a7310bf7914e24f))
* **web:** one design on every page ([#2779](https://github.com/solana-foundation/solana-developer-platform/pull/2779)) ([244edb4](https://github.com/solana-foundation/solana-developer-platform/commit/244edb4bf8c59e6f0d635d84a174e0345803776d))
* **web:** delete every old-address alias ([#2778](https://github.com/solana-foundation/solana-developer-platform/pull/2778)) ([16cc4e6](https://github.com/solana-foundation/solana-developer-platform/commit/16cc4e65eb6c1b6bd97a65224d8cf03a7316346c))
* **api:** drop the unused custody-mode gate and apply #2771 review follow-ups ([#2782](https://github.com/solana-foundation/solana-developer-platform/pull/2782)) ([c56aec0](https://github.com/solana-foundation/solana-developer-platform/commit/c56aec0f74de791c69b0605efcd58aeaaeef7cf2))
* **web:** settings saves through /api/dashboard, not server actions ([#2737](https://github.com/solana-foundation/solana-developer-platform/pull/2737)) ([b856fe7](https://github.com/solana-foundation/solana-developer-platform/commit/b856fe71715ae7ad1e22ac12ea154b659ef3b289))
* **web:** drop unreachable sign-in redirects and own Clerk paths ([#2706](https://github.com/solana-foundation/solana-developer-platform/pull/2706)) ([c1397d6](https://github.com/solana-foundation/solana-developer-platform/commit/c1397d6e379ad4d77019960784cb134eb61c7c33))
* **api:** give counterparty account ids the cpacct_ prefix ([#2673](https://github.com/solana-foundation/solana-developer-platform/pull/2673)) ([b9c138f](https://github.com/solana-foundation/solana-developer-platform/commit/b9c138f3897fd5883115f7c9fad18102bcd497b1))
* **api:** move Issuance, DvP, Private Channels and Rings onto the cluster scope ([#2659](https://github.com/solana-foundation/solana-developer-platform/pull/2659)) ([9e128b4](https://github.com/solana-foundation/solana-developer-platform/commit/9e128b42b470765d2e67ad929590604812b13540))
* **api:** type each signing waist's movement to its calling module (HOO-2098) ([#2641](https://github.com/solana-foundation/solana-developer-platform/pull/2641)) ([12fba6a](https://github.com/solana-foundation/solana-developer-platform/commit/12fba6ad3ce4d37106e4ff2a1af31a0a58eee2b1))
* **docs:** share the playground catalog ([#2639](https://github.com/solana-foundation/solana-developer-platform/pull/2639)) ([dca31c0](https://github.com/solana-foundation/solana-developer-platform/commit/dca31c04b7d27ab1fcd8548ec37a06f40f70be45))
* **payments:** tighten the SOL rent check after review ([#2614](https://github.com/solana-foundation/solana-developer-platform/pull/2614)) ([660e499](https://github.com/solana-foundation/solana-developer-platform/commit/660e499056618133039450dab1187a82dd121560))
* **docs:** drop the vendored design-system stylesheet ([#2595](https://github.com/solana-foundation/solana-developer-platform/pull/2595)) ([eae22a0](https://github.com/solana-foundation/solana-developer-platform/commit/eae22a02dbfb186c0e95f20a6888bfbb625fb78a))
* move API snippets and Shiki highlighting into shared packages ([#2590](https://github.com/solana-foundation/solana-developer-platform/pull/2590)) ([c8e1631](https://github.com/solana-foundation/solana-developer-platform/commit/c8e16319fe501d966240c30dd46b6847665c5ca2))
* **api:** remove the organization delete route ([#2578](https://github.com/solana-foundation/solana-developer-platform/pull/2578)) ([b4a210f](https://github.com/solana-foundation/solana-developer-platform/commit/b4a210f93366c6b9a4e9e3c909526387685d4024))
* **web:** remove the legacy dashboard design ([#2568](https://github.com/solana-foundation/solana-developer-platform/pull/2568)) ([50332c7](https://github.com/solana-foundation/solana-developer-platform/commit/50332c7473b957442235ab72f0d8d8d6d6c8584a))
* **earn:** read the environment and cluster from the scope ([#2554](https://github.com/solana-foundation/solana-developer-platform/pull/2554)) ([5b63b13](https://github.com/solana-foundation/solana-developer-platform/commit/5b63b13c81999389f6463b58b05c53e14005335f))
* **types:** call a module's release level its maturity, not its stage ([#2549](https://github.com/solana-foundation/solana-developer-platform/pull/2549)) ([b2bbb50](https://github.com/solana-foundation/solana-developer-platform/commit/b2bbb508594bf1cd065ffa08851b557707029750))
* **payments:** finish the ramp provider contract (HOO-2086) ([#2492](https://github.com/solana-foundation/solana-developer-platform/pull/2492)) ([62f935e](https://github.com/solana-foundation/solana-developer-platform/commit/62f935eea414ff5a98bdd73f7c1813b885f6ec5b))
* **web:** run the API playground through a catch-all proxy ([#2440](https://github.com/solana-foundation/solana-developer-platform/pull/2440)) ([1a50cdd](https://github.com/solana-foundation/solana-developer-platform/commit/1a50cdd4d3d8a46ed7ed0c1ecf96131dcb9baf4c))
* **payments:** type RPC clients as SolanaRpc, not ReturnType<typeof createRpc> ([#2419](https://github.com/solana-foundation/solana-developer-platform/pull/2419)) ([23deaa4](https://github.com/solana-foundation/solana-developer-platform/commit/23deaa4df81518a5e3b33c9d42b6a11a0c3d16c1))
* **api:** run every background cron as a Cron Definition on the worker ([#2414](https://github.com/solana-foundation/solana-developer-platform/pull/2414)) ([9744867](https://github.com/solana-foundation/solana-developer-platform/commit/9744867a1b434868cf0096627aa6bb5be9c16c44))
* **payments:** write every ramp status through the transition table (HOO-2087) ([#2417](https://github.com/solana-foundation/solana-developer-platform/pull/2417)) ([7951272](https://github.com/solana-foundation/solana-developer-platform/commit/795127244ba5e879d023927b7673ff71c01b7c33))
* **repo:** replace parent-relative imports with workspace aliases ([#2408](https://github.com/solana-foundation/solana-developer-platform/pull/2408)) ([bdb579a](https://github.com/solana-foundation/solana-developer-platform/commit/bdb579a21397bebe4d5ffce7dc05d4eb13c97d50))
* **repo:** enforce import hygiene: no relays, no cycles, declared dependencies, script imports linted in full ([#2407](https://github.com/solana-foundation/solana-developer-platform/pull/2407)) ([0d90a60](https://github.com/solana-foundation/solana-developer-platform/commit/0d90a609947675b0e39a0ce72876fcba3fa64743))
* **packages:** delete package entry barrels; exports lists name each public file ([#2406](https://github.com/solana-foundation/solana-developer-platform/pull/2406)) ([690b3ef](https://github.com/solana-foundation/solana-developer-platform/commit/690b3ef0d46bd0a376206febee8568a2f4ba374c))
* **api:** import from defining files, no re-exports in sdp-api ([#2404](https://github.com/solana-foundation/solana-developer-platform/pull/2404)) ([43f41eb](https://github.com/solana-foundation/solana-developer-platform/commit/43f41ebb33f8ebbee64fffb8bea50f19d3d1ad90))
* **repo:** named exports everywhere a framework does not read the default ([#2403](https://github.com/solana-foundation/solana-developer-platform/pull/2403)) ([a6998c4](https://github.com/solana-foundation/solana-developer-platform/commit/a6998c4bf3f77a45e0dc9c94c6550e9d1db66db5))

### Maintenance

* **payments:** remove the ramp rails drift check ([#2775](https://github.com/solana-foundation/solana-developer-platform/pull/2775)) ([2f91d48](https://github.com/solana-foundation/solana-developer-platform/commit/2f91d4844cacc811bb33611da2c66c790243b42f))
* **web:** revoke the Clerk sessions each Playwright run signs in ([#2770](https://github.com/solana-foundation/solana-developer-platform/pull/2770)) ([e138dc1](https://github.com/solana-foundation/solana-developer-platform/commit/e138dc1cf630d59f82b8f327dbb90b825fb0fd37))
* **web:** keep Playwright traces out of CI artifacts (PRO-2386) ([#2766](https://github.com/solana-foundation/solana-developer-platform/pull/2766)) ([baea897](https://github.com/solana-foundation/solana-developer-platform/commit/baea8974c2e86469f4df7524007d5f0cc3fafc16))
* **doppler:** mask Doppler-injected secrets in Actions logs (PRO-2387) ([#2765](https://github.com/solana-foundation/solana-developer-platform/pull/2765)) ([92bbda4](https://github.com/solana-foundation/solana-developer-platform/commit/92bbda48516bfe845a4afee9ca6c7b1bfd3c0e1f))
* **api:** observe the stale removal's refusal before the commit ([#2746](https://github.com/solana-foundation/solana-developer-platform/pull/2746)) ([8a3299c](https://github.com/solana-foundation/solana-developer-platform/commit/8a3299c6ac39cb214f27c75cdd2b9c9e07037406))
* close pull requests idle for two weeks ([#2725](https://github.com/solana-foundation/solana-developer-platform/pull/2725)) ([5b976f5](https://github.com/solana-foundation/solana-developer-platform/commit/5b976f5f1197aeaa10856aad4a8d28b3b216dda1))
* **deploy:** allow slower production candidate rollout ([#2643](https://github.com/solana-foundation/solana-developer-platform/pull/2643)) ([4e66b4e](https://github.com/solana-foundation/solana-developer-platform/commit/4e66b4e42c9b90ac86f875dc9f01d9d5f044f3da))
* run Biome over the whole repo ([#2683](https://github.com/solana-foundation/solana-developer-platform/pull/2683)) ([1adf087](https://github.com/solana-foundation/solana-developer-platform/commit/1adf087dafb11fdd466d68e8627ed4556b772658))
* **web:** remove unused ESLint setup ([#2682](https://github.com/solana-foundation/solana-developer-platform/pull/2682)) ([a258a52](https://github.com/solana-foundation/solana-developer-platform/commit/a258a52d12058477977f95710ef1375666fa5caf))
* **deps:** bump the minor-patch group with 13 updates ([#2676](https://github.com/solana-foundation/solana-developer-platform/pull/2676)) ([248b349](https://github.com/solana-foundation/solana-developer-platform/commit/248b34917427dcbd58cfaee334556b539489fa57))
* **payments:** add fast-check property tests and fix the two bugs they found ([#2629](https://github.com/solana-foundation/solana-developer-platform/pull/2629)) ([863a652](https://github.com/solana-foundation/solana-developer-platform/commit/863a6522551f1811158b620062681252625e5d7d))
* **deps:** bump the minor-patch group across 1 directory with 35 updates ([#2583](https://github.com/solana-foundation/solana-developer-platform/pull/2583)) ([c1bf343](https://github.com/solana-foundation/solana-developer-platform/commit/c1bf34338e976ac39631d12fb3f873a891655ff2))
* **web:** remove dead code and unused exports flagged by knip ([#2613](https://github.com/solana-foundation/solana-developer-platform/pull/2613)) ([cd4d69a](https://github.com/solana-foundation/solana-developer-platform/commit/cd4d69a05fb29a49b3a1f6e39a1aaebce0fd3753))
* **lint:** ban eval and implied eval (new Function, string timers) ([#2610](https://github.com/solana-foundation/solana-developer-platform/pull/2610)) ([f7a201d](https://github.com/solana-foundation/solana-developer-platform/commit/f7a201dd7935712ea7517e54a54a1de6c5ac4877))
* **deps:** patch the open Dependabot advisories ([#2576](https://github.com/solana-foundation/solana-developer-platform/pull/2576)) ([d735d38](https://github.com/solana-foundation/solana-developer-platform/commit/d735d383e84a8474b8abb2034fda8be030c700e7))
* **api:** delete dead code and drop file-local exports found by knip ([#2566](https://github.com/solana-foundation/solana-developer-platform/pull/2566)) ([d93e203](https://github.com/solana-foundation/solana-developer-platform/commit/d93e203adb9b89691337c7b6d4032ba5ea105f7c))
* **deps:** bump next in /examples/embedded-yield-bank ([#2528](https://github.com/solana-foundation/solana-developer-platform/pull/2528)) ([9a9eddd](https://github.com/solana-foundation/solana-developer-platform/commit/9a9eddd7ad8c7cf548a5b529c34fdd358f09d495))
* **web:** stable-capped render tests for every surface that lists modules ([#2550](https://github.com/solana-foundation/solana-developer-platform/pull/2550)) ([66ba750](https://github.com/solana-foundation/solana-developer-platform/commit/66ba750d6f2a1ae922e741de118f86500a97b7dd))
* gate issuance e2e on the browser e2e matrix result, not the jobs API ([#2526](https://github.com/solana-foundation/solana-developer-platform/pull/2526)) ([a50a0f5](https://github.com/solana-foundation/solana-developer-platform/commit/a50a0f5c8e6e397f672b2e1d4ebcc4d5f9492de5))
* **api:** re-read issuance shard conclusions the jobs API has not settled ([#2520](https://github.com/solana-foundation/solana-developer-platform/pull/2520)) ([275b457](https://github.com/solana-foundation/solana-developer-platform/commit/275b457ad5583886e0081a96c854206ca92277ae))
* **dev:** run pnpm dev in many worktrees at once ([#2443](https://github.com/solana-foundation/solana-developer-platform/pull/2443)) ([efa00bc](https://github.com/solana-foundation/solana-developer-platform/commit/efa00bc044fbb27cd0b661437234b2b64bb18c00))
* **payments:** drop the retired signAndSend stubs from two recurring scope tests ([#2451](https://github.com/solana-foundation/solana-developer-platform/pull/2451)) ([aa99278](https://github.com/solana-foundation/solana-developer-platform/commit/aa99278190588c47bbf9534b659ab2824db2b778))
* **db:** drop the legacy API-key schema after the code ships ([#2398](https://github.com/solana-foundation/solana-developer-platform/pull/2398)) ([af98fcc](https://github.com/solana-foundation/solana-developer-platform/commit/af98fcc1ce4500f6a4e06fc2fbd1e4dad250ee82))
* **api:** run local cron in its own dev worker ([#2363](https://github.com/solana-foundation/solana-developer-platform/pull/2363)) ([e375ee4](https://github.com/solana-foundation/solana-developer-platform/commit/e375ee4278b1908aac33f6d1d0aab37a1e2e533d))
* **api:** drop the unused @solana/transactions dependency ([#2412](https://github.com/solana-foundation/solana-developer-platform/pull/2412)) ([4123423](https://github.com/solana-foundation/solana-developer-platform/commit/4123423c9835997e9600fd6c33e77834b8bf6c88))
* **issuance:** drop the redesign E2E's rate-limit sleeps ([#2409](https://github.com/solana-foundation/solana-developer-platform/pull/2409)) ([95dae44](https://github.com/solana-foundation/solana-developer-platform/commit/95dae44912d812f84ed491b8903301078adf36c2))
* **repo:** trim dead files and duplicate dependencies ([#2402](https://github.com/solana-foundation/solana-developer-platform/pull/2402)) ([0c66e14](https://github.com/solana-foundation/solana-developer-platform/commit/0c66e146f45069f7b17b9a1005d62bc583b7fff4))
* **web:** stop the cross-tab theme e2e signing both tabs out ([#2401](https://github.com/solana-foundation/solana-developer-platform/pull/2401)) ([b21297e](https://github.com/solana-foundation/solana-developer-platform/commit/b21297eb0ac6a825aafdbd5f45dd6fac12658732))

## [0.86.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.85.0...v0.86.0) (2026-10-16)

### ⚠ BREAKING CHANGES

* **payments:** name Kora env KORA_<CLUSTER>_* and drop the bare trio ([#2364](https://github.com/solana-foundation/solana-developer-platform/pull/2364)) ([b6af464](https://github.com/solana-foundation/solana-developer-platform/commit/b6af4647881fa02d34348e0cfc3185c24cbf4fa8))

### Features

* **ramps:** retain verified webhook inbox outcomes (HOO-2038) ([#2378](https://github.com/solana-foundation/solana-developer-platform/pull/2378)) ([3f6c0e0](https://github.com/solana-foundation/solana-developer-platform/commit/3f6c0e0524d5ec66f042a184eb13bc7e5ac452e7))
* **payments:** require Idempotency-Key on money routes, authorize before the key (HOO-1918) ([#2334](https://github.com/solana-foundation/solana-developer-platform/pull/2334)) ([a733470](https://github.com/solana-foundation/solana-developer-platform/commit/a733470f083872b8474ae7c210b56ef55afb2dda))
* **web:** key every dashboard mutation; money routes refuse without a kept key (HOO-1918) ([#2333](https://github.com/solana-foundation/solana-developer-platform/pull/2333)) ([5e1a2d1](https://github.com/solana-foundation/solana-developer-platform/commit/5e1a2d15caa3547cf5efa72ad2e5158ea783c86d))
* **api:** authorize-first Idempotency-Key step and the idempotency_keys table (HOO-1918) ([#2332](https://github.com/solana-foundation/solana-developer-platform/pull/2332)) ([fa28bca](https://github.com/solana-foundation/solana-developer-platform/commit/fa28bca89aca0199a2b55f758c1a0f48d67a1361))
* **dashboard:** read the Overview's network figures from data.solana.com (HOO-2049) ([#2325](https://github.com/solana-foundation/solana-developer-platform/pull/2325)) ([b041207](https://github.com/solana-foundation/solana-developer-platform/commit/b0412070c45716a35c7e3836fe7dee81c7f89216))
* **payments:** name Kora env KORA_<CLUSTER>_* and drop the bare trio ([#2364](https://github.com/solana-foundation/solana-developer-platform/pull/2364)) ([b6af464](https://github.com/solana-foundation/solana-developer-platform/commit/b6af4647881fa02d34348e0cfc3185c24cbf4fa8))
* **dashboard:** [9/11] rebuild Home as the Overview behind new-design-overview ([#2173](https://github.com/solana-foundation/solana-developer-platform/pull/2173)) ([1d29b1c](https://github.com/solana-foundation/solana-developer-platform/commit/1d29b1ca5c59a8ae8a4294d03244e7471c02fe1f))
* **payments:** refresh MoonPay's support matrix for USDC on Solana ([#2344](https://github.com/solana-foundation/solana-developer-platform/pull/2344)) ([e4da5aa](https://github.com/solana-foundation/solana-developer-platform/commit/e4da5aa7f145a58d2f6f45e804beee7ef75428e6))
* **api:** open the cluster scope on project requests and /pay ([#2340](https://github.com/solana-foundation/solana-developer-platform/pull/2340)) ([5e43c75](https://github.com/solana-foundation/solana-developer-platform/commit/5e43c75b3dce1216db7c9e950f3e8ad65cca9c93))
* **api:** run devnet and mainnet Kora locally from one dev command ([#2339](https://github.com/solana-foundation/solana-developer-platform/pull/2339)) ([6e1cb3a](https://github.com/solana-foundation/solana-developer-platform/commit/6e1cb3a32e628fb85c41c153034191f3f62d1376))

### Bug Fixes

* **payments:** read observed wallet history on the project's cluster ([#2383](https://github.com/solana-foundation/solana-developer-platform/pull/2383)) ([06db505](https://github.com/solana-foundation/solana-developer-platform/commit/06db50500af8fa8c638a4dd5d25cbf2de6e1d06c))
* **payments:** read wallet balances on the project's cluster ([#2382](https://github.com/solana-foundation/solana-developer-platform/pull/2382)) ([e1dfe68](https://github.com/solana-foundation/solana-developer-platform/commit/e1dfe68488e3b6d74c2a668a849ebbb3ddaece52))
* **payments:** settle and sponsor payment requests on the project's cluster ([#2381](https://github.com/solana-foundation/solana-developer-platform/pull/2381)) ([1e8f1e1](https://github.com/solana-foundation/solana-developer-platform/commit/1e8f1e14038b4437454bc44d48561e501db8aaa6))
* **payments:** run recurring payments on the project's cluster ([#2379](https://github.com/solana-foundation/solana-developer-platform/pull/2379)) ([c37dfa2](https://github.com/solana-foundation/solana-developer-platform/commit/c37dfa2b0657446d5408ab6f535f6745a7649790))
* **payments:** track pending transfers once per cluster ([#2368](https://github.com/solana-foundation/solana-developer-platform/pull/2368)) ([7283f20](https://github.com/solana-foundation/solana-developer-platform/commit/7283f20d0ca3d11b02daeb796ac97a74f6859be5))
* **payments:** build transfer batches on the project's cluster ([#2369](https://github.com/solana-foundation/solana-developer-platform/pull/2369)) ([19795eb](https://github.com/solana-foundation/solana-developer-platform/commit/19795eb1f42032deb234bfcc4533d80f164ab6a6))
* **payments:** build and confirm single transfers on the project's cluster ([#2366](https://github.com/solana-foundation/solana-developer-platform/pull/2366)) ([b5d69d1](https://github.com/solana-foundation/solana-developer-platform/commit/b5d69d185b47037c5c31a4b289d79a1ae95035ea))
* **api:** sponsor on the project's cluster, never the process default ([#2365](https://github.com/solana-foundation/solana-developer-platform/pull/2365)) ([9966445](https://github.com/solana-foundation/solana-developer-platform/commit/996644596092645bf46338c2321b6f038432bd8a))
* **earn:** match Ondo USDY eligibility metadata to Ondo's rules ([#2371](https://github.com/solana-foundation/solana-developer-platform/pull/2371)) ([2558382](https://github.com/solana-foundation/solana-developer-platform/commit/2558382a6b385092ec74332027bbf9a5285b87b6))
* **api:** stop migrations from stalling live traffic on locks ([#2360](https://github.com/solana-foundation/solana-developer-platform/pull/2360)) ([a9d5e5d](https://github.com/solana-foundation/solana-developer-platform/commit/a9d5e5d063c36fcb1f9cb07b8b175e5b42234149))
* **payments:** keep MoonPay on sandbox keys too ([#2362](https://github.com/solana-foundation/solana-developer-platform/pull/2362)) ([c2378cf](https://github.com/solana-foundation/solana-developer-platform/commit/c2378cfdb5d94af3a7a434b858aad78767736bd2))
* **redaction:** end a quoted secret at its first unescaped quote ([#2359](https://github.com/solana-foundation/solana-developer-platform/pull/2359)) ([122f3bb](https://github.com/solana-foundation/solana-developer-platform/commit/122f3bbe3a9e1559f1c1cf68eb4c818bca71bf25))
* **payments:** say what a failed ramp provider call proves ([#2358](https://github.com/solana-foundation/solana-developer-platform/pull/2358)) ([f9cc86a](https://github.com/solana-foundation/solana-developer-platform/commit/f9cc86a8ec6905f93278e6844ad0d0dbcee388c6))
* **payments:** keep Stripe on sandbox keys and refuse live events ([#2357](https://github.com/solana-foundation/solana-developer-platform/pull/2357)) ([f47f2ea](https://github.com/solana-foundation/solana-developer-platform/commit/f47f2ea18afeff3a7c47cc4bbd6de954a5dec786))
* **web:** disable Previous while the ramp quote is in flight ([#2356](https://github.com/solana-foundation/solana-developer-platform/pull/2356)) ([4d4a0d6](https://github.com/solana-foundation/solana-developer-platform/commit/4d4a0d633f38ae0854469715dd3958ac0955b38b))
* **api:** stop cold-instance 401s after prod deploys ([#2355](https://github.com/solana-foundation/solana-developer-platform/pull/2355)) ([9cc43e3](https://github.com/solana-foundation/solana-developer-platform/commit/9cc43e32dc21736b0d84f32facb2bd38f30805ad))
* **payments:** time out and cap every ramp provider call ([#2354](https://github.com/solana-foundation/solana-developer-platform/pull/2354)) ([66a36d1](https://github.com/solana-foundation/solana-developer-platform/commit/66a36d138dc0c130dc5e4058fc4ae6a95d19a73b))
* **web:** bind ramp wizard quotes to the selection that requested them ([#2346](https://github.com/solana-foundation/solana-developer-platform/pull/2346)) ([cdb23e3](https://github.com/solana-foundation/solana-developer-platform/commit/cdb23e38c7a44a02becc3ad38b5f4770bf40e1f9))
* **web:** shared pages and their skeletons draw only the modules the deployment runs ([#2347](https://github.com/solana-foundation/solana-developer-platform/pull/2347)) ([1808c3a](https://github.com/solana-foundation/solana-developer-platform/commit/1808c3a8c42302158a4bc65c7a49fa5217a8ffa5))
* **payments:** admit ramp quotes as money starts before provider calls ([#2337](https://github.com/solana-foundation/solana-developer-platform/pull/2337)) ([2f72e9b](https://github.com/solana-foundation/solana-developer-platform/commit/2f72e9b85fb777dda763cd6421825ad705ecfce4))
* **ci:** report smoke results only to the solanafoundation Loki ([#2338](https://github.com/solana-foundation/solana-developer-platform/pull/2338)) ([b14ae8f](https://github.com/solana-foundation/solana-developer-platform/commit/b14ae8fe78ccefb0d0dd49bc9e3d34b81bd1ec8e))
* **payments:** lock Stripe onramp sessions to the quoted terms ([#2331](https://github.com/solana-foundation/solana-developer-platform/pull/2331)) ([19b8a53](https://github.com/solana-foundation/solana-developer-platform/commit/19b8a536c3135492cf77bf216c16571aeaee5729))

### Documentation

* document required and accepted Idempotency-Key across the stable API (HOO-1918) ([#2335](https://github.com/solana-foundation/solana-developer-platform/pull/2335)) ([3c25556](https://github.com/solana-foundation/solana-developer-platform/commit/3c25556846db3a60784c88ec8f63fed344c3ec0e))
* **earn:** drop the retired Ondo USDY lockup claim ([#2372](https://github.com/solana-foundation/solana-developer-platform/pull/2372)) ([b87219b](https://github.com/solana-foundation/solana-developer-platform/commit/b87219bddcf0f7ad2fc88e32470344cdadb095bf))
* **api:** add the money admission platform obligation ([#2343](https://github.com/solana-foundation/solana-developer-platform/pull/2343)) ([fe85ef4](https://github.com/solana-foundation/solana-developer-platform/commit/fe85ef4576699cf805bd8ee48a612e7c5c24b234))

### Refactors

* **web:** retire the custody and payments flags; the release channel decides ([#2349](https://github.com/solana-foundation/solana-developer-platform/pull/2349)) ([d64e1ce](https://github.com/solana-foundation/solana-developer-platform/commit/d64e1ceb482a0d3c4be0c81e2d7f1ae99e3f5b85))
* **payments:** move fee payment into @sdp/fee-payment ([#2341](https://github.com/solana-foundation/solana-developer-platform/pull/2341)) ([bbc8971](https://github.com/solana-foundation/solana-developer-platform/commit/bbc8971536550b2f032c7faa8111cf63375a312e))

### Maintenance

* **lint:** keep every RPC import fence in force outside the files they exempt (HOO-1620) ([#2389](https://github.com/solana-foundation/solana-developer-platform/pull/2389)) ([0fb3f1e](https://github.com/solana-foundation/solana-developer-platform/commit/0fb3f1e2c0b5179c315e4ba7ae15cc9a829657c1))
* stabilize concurrent portfolio and event scope tests ([#2386](https://github.com/solana-foundation/solana-developer-platform/pull/2386)) ([0755a3d](https://github.com/solana-foundation/solana-developer-platform/commit/0755a3d27eabe4fbdb64f99ac19814ddad4b0f4c))
* **ramps:** remove BVNK integration ([#2374](https://github.com/solana-foundation/solana-developer-platform/pull/2374)) ([4a9b18b](https://github.com/solana-foundation/solana-developer-platform/commit/4a9b18b102104908f226255bd84d89519e3e9d41))
* **deploy:** hold prod on a failed canary and add a one-click rollback ([#2361](https://github.com/solana-foundation/solana-developer-platform/pull/2361)) ([54c4de4](https://github.com/solana-foundation/solana-developer-platform/commit/54c4de4e9a1080815360017dc67bb3139452d86f))
* **ramps:** retire Coinbase onramp ([#2367](https://github.com/solana-foundation/solana-developer-platform/pull/2367)) ([9682a5b](https://github.com/solana-foundation/solana-developer-platform/commit/9682a5b5035dc698b3c400cdcf397e9c5787ce09))
* **api:** drop the policy engine tables (HOO-1889) ([#2274](https://github.com/solana-foundation/solana-developer-platform/pull/2274)) ([66071c5](https://github.com/solana-foundation/solana-developer-platform/commit/66071c511f9fce4aae3f5bf06c45fff420d65e55))
* **db:** bind counterparty provider accounts to their counterparty's tenancy ([#2352](https://github.com/solana-foundation/solana-developer-platform/pull/2352)) ([e4d380b](https://github.com/solana-foundation/solana-developer-platform/commit/e4d380b9fbd6ebb61020c514de82d5a9649db950))
* **db:** enforce project_id on project-scoped tables and drop dead tables ([#2351](https://github.com/solana-foundation/solana-developer-platform/pull/2351)) ([2811b09](https://github.com/solana-foundation/solana-developer-platform/commit/2811b098a128434deccfce9412610665f324c07b))
* **api:** let a breaking migration PR change test helpers ([#2350](https://github.com/solana-foundation/solana-developer-platform/pull/2350)) ([c128bfc](https://github.com/solana-foundation/solana-developer-platform/commit/c128bfc2fe77145545d2eaeb27ac825af256d7d0))
* **api:** seed every project-scoped row with a project ([#2345](https://github.com/solana-foundation/solana-developer-platform/pull/2345)) ([d998cdf](https://github.com/solana-foundation/solana-developer-platform/commit/d998cdfa81b969ec64f152d7dfcd7fb6bbb2cb45))
* **api:** remove the legacy kora:up/down/logs scripts ([#2342](https://github.com/solana-foundation/solana-developer-platform/pull/2342)) ([fb3fa55](https://github.com/solana-foundation/solana-developer-platform/commit/fb3fa555bdeb6af873fe88debca0007e2b42f723))

## [0.85.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.84.0...v0.85.0) (2026-10-13)

### Features

* **payments:** validate ramp provider responses and add a contract suite ([#2327](https://github.com/solana-foundation/solana-developer-platform/pull/2327)) ([ef89788](https://github.com/solana-foundation/solana-developer-platform/commit/ef89788f58cda624431b4596e12c67b239d9329c))
* **payments:** keep provider error text out of API responses ([#2326](https://github.com/solana-foundation/solana-developer-platform/pull/2326)) ([b987b37](https://github.com/solana-foundation/solana-developer-platform/commit/b987b3738277a41a6bb9c54737f4ad25b6a57f83))
* **api:** the custody signer and fee sponsor refuse money starts an organization may not make ([#2263](https://github.com/solana-foundation/solana-developer-platform/pull/2263)) ([90423e5](https://github.com/solana-foundation/solana-developer-platform/commit/90423e5dcf0d8ed5bc46a57fbc7b63a006f23b99))

### Bug Fixes

* **api:** authentication reads organization and key status fresh on every request ([#2262](https://github.com/solana-foundation/solana-developer-platform/pull/2262)) ([affe109](https://github.com/solana-foundation/solana-developer-platform/commit/affe1097b7c5a812481e818cdf1d623fc9db3f28))

### Refactors

* **payments:** ramp settlements write through one transition table ([#2330](https://github.com/solana-foundation/solana-developer-platform/pull/2330)) ([ae031f9](https://github.com/solana-foundation/solana-developer-platform/commit/ae031f91ab131ba78c1175fbf014068f9b30bfa5))
* **payments:** remove Lightspark and retire its provider id ([#2322](https://github.com/solana-foundation/solana-developer-platform/pull/2322)) ([139da90](https://github.com/solana-foundation/solana-developer-platform/commit/139da90171b5ea5e2541ce285bec43a37fe1fab4))

### Maintenance

* **api:** pin the constructors that could bypass the signing waists, and record ADR 0007 ([#2264](https://github.com/solana-foundation/solana-developer-platform/pull/2264)) ([eeafb7f](https://github.com/solana-foundation/solana-developer-platform/commit/eeafb7f43b83078b863172ceb6487272730c8135))
* **web:** match the redesigned wallet card link in the stage smoke ([#2323](https://github.com/solana-foundation/solana-developer-platform/pull/2323)) ([b57d1b4](https://github.com/solana-foundation/solana-developer-platform/commit/b57d1b43dc2cb17985a34bff3a147a5ddbef7a38))

## [0.84.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.83.1...v0.84.0) (2026-10-13)

### ⚠ BREAKING CHANGES

* **rpc:** remove BYOK RPC and per-org/project RPC provider selection ([#2216](https://github.com/solana-foundation/solana-developer-platform/pull/2216)) ([9c501de](https://github.com/solana-foundation/solana-developer-platform/commit/9c501deb78ed5ce7d4f7d31386c42acab4e13de7))

### Features

* **wallets:** [8/11] redesign Wallets behind new-design-wallets ([#2172](https://github.com/solana-foundation/solana-developer-platform/pull/2172)) ([bc0a902](https://github.com/solana-foundation/solana-developer-platform/commit/bc0a902b1e6248056eb8a77c795ad84876f78705))
* **earn:** promote Earn to the beta release channel ([#2298](https://github.com/solana-foundation/solana-developer-platform/pull/2298)) ([066ea5d](https://github.com/solana-foundation/solana-developer-platform/commit/066ea5d14b6f689d828b2f4bdb03259c1979c80a))
* **rpc:** add the ambient cluster scope and the createClusterRpc door ([#2196](https://github.com/solana-foundation/solana-developer-platform/pull/2196)) ([3e63d5f](https://github.com/solana-foundation/solana-developer-platform/commit/3e63d5f95e44eb308a07321e25bd18e367ea04d7))
* **web:** replace wallet policy screens with allowed operations on API keys (HOO-1889) ([#2269](https://github.com/solana-foundation/solana-developer-platform/pull/2269)) ([05e312d](https://github.com/solana-foundation/solana-developer-platform/commit/05e312dd295865150461ba8e949aec80c2d3ccb0))
* **payments:** [7/11] add a Payments demo mode behind payments-demo-mode ([#2171](https://github.com/solana-foundation/solana-developer-platform/pull/2171)) ([0428151](https://github.com/solana-foundation/solana-developer-platform/commit/0428151128cd7c672bd793f1601e973af176da55))
* **payments:** [6/11] redesign the Payments overview, Transactions, Requests and Schedules behind new-design-activity ([#2170](https://github.com/solana-foundation/solana-developer-platform/pull/2170)) ([46caa29](https://github.com/solana-foundation/solana-developer-platform/commit/46caa293840eeb6e79546e939706dd0367283f02))
* **web:** custody setup and integrations follow project availability ([#2249](https://github.com/solana-foundation/solana-developer-platform/pull/2249)) ([01f6978](https://github.com/solana-foundation/solana-developer-platform/commit/01f69780a09b7ca9575c1577008c65fefcd39ade))
* **api:** one release-channel gate for ramp and Earn providers ([#2248](https://github.com/solana-foundation/solana-developer-platform/pull/2248)) ([8f40c35](https://github.com/solana-foundation/solana-developer-platform/commit/8f40c355f9074f84988753f4a1fa732ad5e5b6fa))
* **api:** project-scoped provider availability endpoint ([#2247](https://github.com/solana-foundation/solana-developer-platform/pull/2247)) ([6024c0d](https://github.com/solana-foundation/solana-developer-platform/commit/6024c0d0e854f6bb4b37509df738226189f61a3a))
* **wallets:** migration: drop custody defaults; Managed configs Sandbox-only ([#2246](https://github.com/solana-foundation/solana-developer-platform/pull/2246)) ([326842d](https://github.com/solana-foundation/solana-developer-platform/commit/326842dbd03022151d85419db225b89c4095c3e5))
* **wallets:** Production projects use BYOK custody only ([#2244](https://github.com/solana-foundation/solana-developer-platform/pull/2244)) ([489d933](https://github.com/solana-foundation/solana-developer-platform/commit/489d933b11c901e8368661b18b61986a6ec6fd22))
* **wallets:** remove custody defaults from the API ([#2243](https://github.com/solana-foundation/solana-developer-platform/pull/2243)) ([e35b102](https://github.com/solana-foundation/solana-developer-platform/commit/e35b1020f90e99b85d24ccc994cdf273e59d86a7))
* **wallets:** drop custody defaults from the dashboard and docs ([#2242](https://github.com/solana-foundation/solana-developer-platform/pull/2242)) ([10c4056](https://github.com/solana-foundation/solana-developer-platform/commit/10c40565f11b1f9d946f818b3e20b84e959cc0a6))
* **wallets:** migrate org-level custody into each organization's Sandbox project ([#2240](https://github.com/solana-foundation/solana-developer-platform/pull/2240)) ([f2da732](https://github.com/solana-foundation/solana-developer-platform/commit/f2da732118f92d6b49a38f8fec1bdaf57087b348))
* **wallets:** make custody project-only ([#2239](https://github.com/solana-foundation/solana-developer-platform/pull/2239)) ([fd236c0](https://github.com/solana-foundation/solana-developer-platform/commit/fd236c004d056b2907e0f203fcd7d4666f54a663))
* **wallets:** stage custody providers per mode by release channel ([#2237](https://github.com/solana-foundation/solana-developer-platform/pull/2237)) ([931cb7c](https://github.com/solana-foundation/solana-developer-platform/commit/931cb7cb1255f32e7e21ac157e7e8e20e363348e))
* **api-keys:** add allowed operations to API keys (HOO-1889) ([#2236](https://github.com/solana-foundation/solana-developer-platform/pull/2236)) ([f60bfa9](https://github.com/solana-foundation/solana-developer-platform/commit/f60bfa9cac35c9a9b6a2bc7f9ec2f23c57198061))
* **payments:** [5/11] redesign Transactions and the Payments plumbing behind new-design-activity ([#2192](https://github.com/solana-foundation/solana-developer-platform/pull/2192)) ([1c3853e](https://github.com/solana-foundation/solana-developer-platform/commit/1c3853e4888e1c1f2303ec1da6f17ea2a5ab999d))
* **payments:** [4/11] redesign Pay and Deposit behind new-design-pay-deposit flag ([#2169](https://github.com/solana-foundation/solana-developer-platform/pull/2169)) ([5be146b](https://github.com/solana-foundation/solana-developer-platform/commit/5be146b2fb5a1f598a78b3f21be3867c798c3ded))
* **web:** scope every dashboard page and request to the Project in its URL ([#2234](https://github.com/solana-foundation/solana-developer-platform/pull/2234)) ([45a4594](https://github.com/solana-foundation/solana-developer-platform/commit/45a459496f334d599c9b170eef4c4820243e4480))
* **payments:** redesign Contacts behind new-design-contacts ([#2168](https://github.com/solana-foundation/solana-developer-platform/pull/2168)) ([f8b7f51](https://github.com/solana-foundation/solana-developer-platform/commit/f8b7f511cf3cafe8d460b876fcbc022ac3a00b37))
* **web:** cap dashboard module flags at the deployment's release channel ([#2223](https://github.com/solana-foundation/solana-developer-platform/pull/2223)) ([98b333a](https://github.com/solana-foundation/solana-developer-platform/commit/98b333a145db9687ae70fb77b5276e404d19f633))
* **api:** exclude policies outside their release channel ([#2222](https://github.com/solana-foundation/solana-developer-platform/pull/2222)) ([13af8fb](https://github.com/solana-foundation/solana-developer-platform/commit/13af8fb5831193626afbe37370a9dbdd47b5743b))
* **api:** refuse issuance and ramps outside their release channel ([#2221](https://github.com/solana-foundation/solana-developer-platform/pull/2221)) ([d7e66ac](https://github.com/solana-foundation/solana-developer-platform/commit/d7e66ac1d341e193d73bb840c17c476b26c71c93))
* **api:** add release channels that cap which modules a deployment runs ([#2220](https://github.com/solana-foundation/solana-developer-platform/pull/2220)) ([f068121](https://github.com/solana-foundation/solana-developer-platform/commit/f068121144a43295f150b52dab13d8cab6bc99e8))
* **db:** drop BYOK RPC tables, credentials, and settings keys ([#2217](https://github.com/solana-foundation/solana-developer-platform/pull/2217)) ([cbd996d](https://github.com/solana-foundation/solana-developer-platform/commit/cbd996d4d45ea53d7980147f5c4512a0f06955a6))

### Bug Fixes

* **api:** one access check for ramp routes ([#2288](https://github.com/solana-foundation/solana-developer-platform/pull/2288)) ([700a773](https://github.com/solana-foundation/solana-developer-platform/commit/700a7738a425ddef3f4b8acbb50c0b8165392717))
* **payments:** send MoonPay's Solana currency codes and per-currency limits ([#2279](https://github.com/solana-foundation/solana-developer-platform/pull/2279)) ([639650b](https://github.com/solana-foundation/solana-developer-platform/commit/639650bebe6b96a857b1564fa674521b062ad898))
* **api:** run ramp webhook replay from the managed reconciliation job ([#2277](https://github.com/solana-foundation/solana-developer-platform/pull/2277)) ([88d17cd](https://github.com/solana-foundation/solana-developer-platform/commit/88d17cd549a8d1ee6bd3fba49e3e0e16bb135a91))
* **api:** close review gaps from the policy engine removal ([#2272](https://github.com/solana-foundation/solana-developer-platform/pull/2272)) ([36de8e2](https://github.com/solana-foundation/solana-developer-platform/commit/36de8e2c9d8e5f46639880d79cde390ee1e877ca))
* **web:** gate wallet connection links and custody setup on availability and role ([#2260](https://github.com/solana-foundation/solana-developer-platform/pull/2260)) ([a65235c](https://github.com/solana-foundation/solana-developer-platform/commit/a65235c5a548bdeec5833511b0832ac0a2d41399))
* **payments:** stop recurring payments and /pay starting money for deleted or unentitled orgs ([#2245](https://github.com/solana-foundation/solana-developer-platform/pull/2245)) ([f4be9ff](https://github.com/solana-foundation/solana-developer-platform/commit/f4be9ff2d9de65b20091a5b531d1f1452b47a65f))
* **web:** follow the release channel in module lists, and lint raw-list imports ([#2241](https://github.com/solana-foundation/solana-developer-platform/pull/2241)) ([f2070fa](https://github.com/solana-foundation/solana-developer-platform/commit/f2070fa44108501020bb832e8441e1fbe79a7e9d))
* **api:** enforce the production entitlement on every production project path ([#2228](https://github.com/solana-foundation/solana-developer-platform/pull/2228)) ([9946a52](https://github.com/solana-foundation/solana-developer-platform/commit/9946a525e14bffbbf6b5e4d2888e2211374f7f31))
* **ci:** gate prod migration approval on stage job results, not the dispatching run's status ([#2227](https://github.com/solana-foundation/solana-developer-platform/pull/2227)) ([b581c22](https://github.com/solana-foundation/solana-developer-platform/commit/b581c2231f60e18be4230a3e4ef17512ce801247))
* **earn:** harden intent recovery and balance updates ([#2178](https://github.com/solana-foundation/solana-developer-platform/pull/2178)) ([b08c547](https://github.com/solana-foundation/solana-developer-platform/commit/b08c547e876c94afc1720e210e879d5f3c291a5f))
* **web:** open the submenu-linked tab on first click ([#2202](https://github.com/solana-foundation/solana-developer-platform/pull/2202)) ([c6faba8](https://github.com/solana-foundation/solana-developer-platform/commit/c6faba89d3998a0bdeefc48bf6ce25ff72c6bf85))
* **custody:** refuse stored local signing keys in managed deployments ([#2201](https://github.com/solana-foundation/solana-developer-platform/pull/2201)) ([36528bd](https://github.com/solana-foundation/solana-developer-platform/commit/36528bdd0618bbfeda2dd8513a9b61c368eccccc))

### Performance Improvements

* **earn:** leaner Hastra and WisdomTree builds, web backoff (5/5) ([cc6b438](https://github.com/solana-foundation/solana-developer-platform/commit/cc6b438dc5fb8da2e5895dea2340f8177cc2bbeb))
* **jupiter-lend:** read a holding in 7 RPC requests, not 13 (4/5) ([643d53b](https://github.com/solana-foundation/solana-developer-platform/commit/643d53b8766a847a185bf2d01ff1d3d336e0aa9e))
* **kamino:** batch position reads and build inputs (3/5) ([49bb831](https://github.com/solana-foundation/solana-developer-platform/commit/49bb831be4830677206b57b30f0a3c7f8e663235))
* **veda:** read a holding in 10 RPC requests cold, 5 warm (2/5) ([73f5434](https://github.com/solana-foundation/solana-developer-platform/commit/73f5434b2b88931d8f36d62444b54a61b624feb2))
* **rpc:** reuse outbound sockets and re-send dead-socket reads (1/5) ([#2187](https://github.com/solana-foundation/solana-developer-platform/pull/2187)) ([aed0b1c](https://github.com/solana-foundation/solana-developer-platform/commit/aed0b1cce5fa1822dd6266d97b6ec36dbfc6845d))

### Refactors

* **payments:** remove Mural and keep retired ramp providers readable ([#2293](https://github.com/solana-foundation/solana-developer-platform/pull/2293)) ([27e33f4](https://github.com/solana-foundation/solana-developer-platform/commit/27e33f4586a1b2d41c62ba207e7be8fef2f90633))
* **api-keys:** rename the Rings allowed-operations family to privacy (HOO-1889) ([#2256](https://github.com/solana-foundation/solana-developer-platform/pull/2256)) ([b6a392c](https://github.com/solana-foundation/solana-developer-platform/commit/b6a392cb9691ea17a315a0df6ace73540621049d))
* **rpc:** remove BYOK RPC and per-org/project RPC provider selection ([#2216](https://github.com/solana-foundation/solana-developer-platform/pull/2216)) ([9c501de](https://github.com/solana-foundation/solana-developer-platform/commit/9c501deb78ed5ce7d4f7d31386c42acab4e13de7))

### Maintenance

* **docs:** share the team code standards with Greptile and agents ([#2271](https://github.com/solana-foundation/solana-developer-platform/pull/2271)) ([30bb5ab](https://github.com/solana-foundation/solana-developer-platform/commit/30bb5abe109ca3dc915595af1f3f36388cb5dd34))
* **web:** stage smoke probes only modules the API's release channel serves ([#2297](https://github.com/solana-foundation/solana-developer-platform/pull/2297)) ([d54a186](https://github.com/solana-foundation/solana-developer-platform/commit/d54a186887e8702423dc0a794b43a629808b9c6b))
* **api:** stop referencing the policy engine tables (HOO-1889) ([#2273](https://github.com/solana-foundation/solana-developer-platform/pull/2273)) ([abe4827](https://github.com/solana-foundation/solana-developer-platform/commit/abe482790df3df9f2bb1a9b9f463d40055faee05))
* **payments:** run the production-revocation skip on a BYOK production project ([#2261](https://github.com/solana-foundation/solana-developer-platform/pull/2261)) ([56ab061](https://github.com/solana-foundation/solana-developer-platform/commit/56ab06123ae80c5131465a98747582dee4efd2dd))
* **api:** let a breaking migration PR change test files ([#2259](https://github.com/solana-foundation/solana-developer-platform/pull/2259)) ([568c1da](https://github.com/solana-foundation/solana-developer-platform/commit/568c1da6d728d1958538a0424873e2cd4cb70718))
* **api:** diff the migration compat check against the PR's own base ([#2255](https://github.com/solana-foundation/solana-developer-platform/pull/2255)) ([4f27714](https://github.com/solana-foundation/solana-developer-platform/commit/4f277140fd6d903230eb73a7ac5692c16a310b7d))
* **api:** flush only the worker's Redis database in raw-Redis suites ([#2258](https://github.com/solana-foundation/solana-developer-platform/pull/2258)) ([bcb8c80](https://github.com/solana-foundation/solana-developer-platform/commit/bcb8c804921d38525a3d86a1a61f44735251c429))
* fix the filter-menu timeout flake and retry Doppler OIDC login ([#2253](https://github.com/solana-foundation/solana-developer-platform/pull/2253)) ([0effc4f](https://github.com/solana-foundation/solana-developer-platform/commit/0effc4f6290d16a672154dd8ddccece921f25a24))
* also publish smoke results to the solanafoundation Loki tenant ([#2235](https://github.com/solana-foundation/solana-developer-platform/pull/2235)) ([b740183](https://github.com/solana-foundation/solana-developer-platform/commit/b74018391097c79e979fd5c3be2f4cb9ea4c16e3))
* **deps:** bump next in /examples/embedded-yield-bank ([#2231](https://github.com/solana-foundation/solana-developer-platform/pull/2231)) ([3b3a6ea](https://github.com/solana-foundation/solana-developer-platform/commit/3b3a6ea78c085de78e9b6fdbaba421935453f96c))
* **deps:** bump next from 16.3.6 to 16.3.8 ([#2232](https://github.com/solana-foundation/solana-developer-platform/pull/2232)) ([5825d7a](https://github.com/solana-foundation/solana-developer-platform/commit/5825d7ac9490ec000bdd1d6a200ee5d645cb0f8a))
* **api:** require every route to be filed under a module and refused outside its release channel ([#2224](https://github.com/solana-foundation/solana-developer-platform/pull/2224)) ([23b6b41](https://github.com/solana-foundation/solana-developer-platform/commit/23b6b410383839697c65a651df36b5c087f32463))
* **branch-rules:** sync the baseline with the live required-checks ruleset; fit drift alerts in a Slack section ([#2226](https://github.com/solana-foundation/solana-developer-platform/pull/2226)) ([ab0c4b6](https://github.com/solana-foundation/solana-developer-platform/commit/ab0c4b6baf7df47de825e20b74c7d4a2535e059a))
* **web:** release sdp-web production with each prod API deploy ([#2164](https://github.com/solana-foundation/solana-developer-platform/pull/2164)) ([af335e8](https://github.com/solana-foundation/solana-developer-platform/commit/af335e88f8e023fdd64ebf1e5ffc27f505a9019d))
* **docker:** bump node:24-slim base image digest ([#2219](https://github.com/solana-foundation/solana-developer-platform/pull/2219)) ([8a71e3d](https://github.com/solana-foundation/solana-developer-platform/commit/8a71e3de1ea0f6de0a1e026a4773ff0a2d1e8590))
* **dev:** keep the turbo TUI up when a dev task fails ([#2205](https://github.com/solana-foundation/solana-developer-platform/pull/2205)) ([43618c4](https://github.com/solana-foundation/solana-developer-platform/commit/43618c40a8e971b56f9eecaa80f305584601aac9))

## [0.83.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.83.0...v0.83.1) (2026-10-05)

### Refactors

* **ui:** move dashboard primitives into @sdp/ui ([9d0c88c](https://github.com/solana-foundation/solana-developer-platform/commit/9d0c88cf2d0dd3ea2f307ff60de626e376fee891))

## [0.83.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.82.0...v0.83.0) (2026-10-05)

### Features

* **dashboard:** [1/11] add the new design foundation with per-area flags ([#2177](https://github.com/solana-foundation/solana-developer-platform/pull/2177)) ([6889633](https://github.com/solana-foundation/solana-developer-platform/commit/6889633e1f415886da402f84c6504e541f3d7578))

### Maintenance

* **scripts:** prune dead root scripts and collapse dev:local into dev ([#2181](https://github.com/solana-foundation/solana-developer-platform/pull/2181)) ([2813d52](https://github.com/solana-foundation/solana-developer-platform/commit/2813d52ddd82e76b535f315cdbedb1d734b87cb9))

## [0.82.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.81.0...v0.82.0) (2026-10-03)

### Features

* **design-tokens:** [1/10] add the @sdp/design-tokens package ([#2176](https://github.com/solana-foundation/solana-developer-platform/pull/2176)) ([3c8869c](https://github.com/solana-foundation/solana-developer-platform/commit/3c8869cb16b5c3e4c93a2f8b27d90d81bb6ffd07))
* **earn:** redeem a position's held wYLDS at par ([8b8231c](https://github.com/solana-foundation/solana-developer-platform/commit/8b8231ce462c191323efb42edfebf280514c9695))

### Bug Fixes

* **wallets:** keep wallet detail balances current ([#2180](https://github.com/solana-foundation/solana-developer-platform/pull/2180)) ([54c9ce5](https://github.com/solana-foundation/solana-developer-platform/commit/54c9ce577e2d0f45dd5abf06d07bdc4609d1bf70))
* **api:** repair local Clerk setup docs and org:tier:local ([#2179](https://github.com/solana-foundation/solana-developer-platform/pull/2179)) ([c10a759](https://github.com/solana-foundation/solana-developer-platform/commit/c10a759c3219294549c50e110e752e647032069d))
* **earn:** harden Kamino settlement and rent handling ([#2163](https://github.com/solana-foundation/solana-developer-platform/pull/2163)) ([14ba045](https://github.com/solana-foundation/solana-developer-platform/commit/14ba0455eea092725f6a8995fc2b92e2dd62badf))
* **earn:** harden Ondo swaps and settlement recovery ([#2161](https://github.com/solana-foundation/solana-developer-platform/pull/2161)) ([f9d9620](https://github.com/solana-foundation/solana-developer-platform/commit/f9d9620b18bd0ddea7152d9ce8bd501d83218c2a))
* **earn:** harden Veda async withdrawal reconciliation ([#2162](https://github.com/solana-foundation/solana-developer-platform/pull/2162)) ([bfef26b](https://github.com/solana-foundation/solana-developer-platform/commit/bfef26be8b05535e4efa894d10a49612df5f5ffa))
* **earn:** keep a cancelled Hastra request's wYLDS on its position ([900c8fc](https://github.com/solana-foundation/solana-developer-platform/commit/900c8fcccd4d46530bb9f534ea305d3b359eb4be))
* **earn:** treat wYLDS left by a cancelled redemption as share backing ([#2160](https://github.com/solana-foundation/solana-developer-platform/pull/2160)) ([3251a30](https://github.com/solana-foundation/solana-developer-platform/commit/3251a30acd05ec0a8aa0ca701e26f345399cba62))
* **earn:** name open queued withdrawals in earnings and reconciliation ([308868d](https://github.com/solana-foundation/solana-developer-platform/commit/308868d5373e294d53041112f97340d1f4a0fd17))

### Refactors

* **auth:** remove the legacy cookie session and login tracking ([#2183](https://github.com/solana-foundation/solana-developer-platform/pull/2183)) ([7c0d87d](https://github.com/solana-foundation/solana-developer-platform/commit/7c0d87d7279a9b62fd18e9b69ab195c4d17519f0))

### Maintenance

* **deps:** bump the minor-patch group across 1 directory with 27 updates ([#2186](https://github.com/solana-foundation/solana-developer-platform/pull/2186)) ([6e90096](https://github.com/solana-foundation/solana-developer-platform/commit/6e9009650a4f1d991104a68e8220612024f75f44))
* **earn:** describe Hastra PRIME's source as Figure home equity lending ([f12c4fa](https://github.com/solana-foundation/solana-developer-platform/commit/f12c4fa80c5c5e04a0bee6207e326867213a3bfd))

## [0.81.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.80.0...v0.81.0) (2026-09-29)

### Features

* **payments:** sandbox simulate takes only transferId and calls the provider once ([#2056](https://github.com/solana-foundation/solana-developer-platform/pull/2056)) ([4e36bc2](https://github.com/solana-foundation/solana-developer-platform/commit/4e36bc2497163da5daa5a7275322288106ca670f))
* **earn:** restore Sentora PYUSD, format Earn money as dollars ([#2027](https://github.com/solana-foundation/solana-developer-platform/pull/2027)) ([0f9b26f](https://github.com/solana-foundation/solana-developer-platform/commit/0f9b26f295620f75c721803c45675f93f08fb7e1))

### Bug Fixes

* **web:** localize the global not-found page ([#2150](https://github.com/solana-foundation/solana-developer-platform/pull/2150)) ([f31813d](https://github.com/solana-foundation/solana-developer-platform/commit/f31813d81d8b0a1cfcf40886cd2ba67e100d8fce))
* **treasury:** retire projected vault balances on a fresh read ([#2026](https://github.com/solana-foundation/solana-developer-platform/pull/2026)) ([4332a37](https://github.com/solana-foundation/solana-developer-platform/commit/4332a37a6d6d2d4aa885605c50c25c523d73329b))
* **web:** match Clerk social buttons by their rendered Continue labels ([#2047](https://github.com/solana-foundation/solana-developer-platform/pull/2047)) ([5115a6c](https://github.com/solana-foundation/solana-developer-platform/commit/5115a6c383752562eca3e74702b95b32e83af45f))
* implement APE-705 ([#2023](https://github.com/solana-foundation/solana-developer-platform/pull/2023)) ([1519110](https://github.com/solana-foundation/solana-developer-platform/commit/15191105232b5675013c2b4a2e6f9d02cece0d06))
* implement APE-717 ([#2022](https://github.com/solana-foundation/solana-developer-platform/pull/2022)) ([04613f4](https://github.com/solana-foundation/solana-developer-platform/commit/04613f4230e61459e763e9ad013a33001e350453))
* **earn:** redact the SDP-wide aggregate from vault exposure cap responses (SOLA9-9) ([#2018](https://github.com/solana-foundation/solana-developer-platform/pull/2018)) ([827aab4](https://github.com/solana-foundation/solana-developer-platform/commit/827aab441c6689ec7ef3c06d40d3d94aaabfe8a0))
* **issuance:** use the client signer as fee payer for client-signed prepares ([#1996](https://github.com/solana-foundation/solana-developer-platform/pull/1996)) ([76ae1ec](https://github.com/solana-foundation/solana-developer-platform/commit/76ae1ec11ee6c1bfd198b2c009008f14f5658356))
* **wallets:** audit default wallet changes made during wallet creation ([#1999](https://github.com/solana-foundation/solana-developer-platform/pull/1999)) ([a9d4f6b](https://github.com/solana-foundation/solana-developer-platform/commit/a9d4f6be9072ec7ac5a1178331e6cb5ff5ec86dd))

### Documentation

* **embedded-yield:** document manual Vercel deploys demo ([728fcb6](https://github.com/solana-foundation/solana-developer-platform/commit/728fcb666ebb3f602727b47a36eff42a1687775b))

### Refactors

* **payments:** split ramps into routes/payments/ramps onramp, offramp and events sub-apps ([#2014](https://github.com/solana-foundation/solana-developer-platform/pull/2014)) ([7547e7b](https://github.com/solana-foundation/solana-developer-platform/commit/7547e7b0bd4441b47424f19d45c42e6ecef8ff34))
* **payments:** move wallet balances and policies into a routes/payments/wallet-policies sub-app ([#2013](https://github.com/solana-foundation/solana-developer-platform/pull/2013)) ([b20baf7](https://github.com/solana-foundation/solana-developer-platform/commit/b20baf77c6da74835094a85157fea49ffe9675ab))
* **payments:** move recurring payments into a routes/payments/recurring-payments sub-app ([#2012](https://github.com/solana-foundation/solana-developer-platform/pull/2012)) ([be84002](https://github.com/solana-foundation/solana-developer-platform/commit/be840022e3a2b52bc2958eb9525668724a3f16b8))
* **payments:** move subscription plans and subscriptions into routes/payments sub-apps ([#2011](https://github.com/solana-foundation/solana-developer-platform/pull/2011)) ([4b7ee0d](https://github.com/solana-foundation/solana-developer-platform/commit/4b7ee0d75152f3160b4eb49a52961b4851369d4b))
* **payments:** move payment requests into a routes/payments/payment-requests sub-app ([#2008](https://github.com/solana-foundation/solana-developer-platform/pull/2008)) ([58913a4](https://github.com/solana-foundation/solana-developer-platform/commit/58913a440e0d72f0cfe1d7d6b3455b512148341e))

### Maintenance

* **deploy:** migrations ride merge deploys behind a schema approval and a rollback-compat lint ([#2017](https://github.com/solana-foundation/solana-developer-platform/pull/2017)) ([6e6e8a2](https://github.com/solana-foundation/solana-developer-platform/commit/6e6e8a2a1db4780c3b9f823b265d49c1616008a5))
* **deploy:** post the deploy-start notice in green, matching trading infra ([#1978](https://github.com/solana-foundation/solana-developer-platform/pull/1978)) ([662f384](https://github.com/solana-foundation/solana-developer-platform/commit/662f384a0a9293b9ea2b5128a35d215e4782928e))
* tighten remaining tautological and truthy-rejection assertions ([#2021](https://github.com/solana-foundation/solana-developer-platform/pull/2021)) ([a78f381](https://github.com/solana-foundation/solana-developer-platform/commit/a78f38134018302112c390c14b26db3494585c79))
* **earn:** exercise real vault lookup-table failure handling ([#2007](https://github.com/solana-foundation/solana-developer-platform/pull/2007)) ([7d9b152](https://github.com/solana-foundation/solana-developer-platform/commit/7d9b1529e95cef38b15986cb552980c568939b8b))

## [0.80.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.79.0...v0.80.0) (2026-09-23)

### Features

* **earn:** Hastra / PRIME ([#1986](https://github.com/solana-foundation/solana-developer-platform/pull/1986)) ([57be9ed](https://github.com/solana-foundation/solana-developer-platform/commit/57be9ed1a316abda19cdcef324d247e0e2b049b5))
* **payments:** MoneyGram custodial mode with server-read deposits and profile-id customer link ([#1971](https://github.com/solana-foundation/solana-developer-platform/pull/1971)) ([d433d43](https://github.com/solana-foundation/solana-developer-platform/commit/d433d43c43e72bc586eeb5df2f486d97b7244942))
* **earn:** publish queued withdrawals for Embedded Yield ([#1987](https://github.com/solana-foundation/solana-developer-platform/pull/1987)) ([908878c](https://github.com/solana-foundation/solana-developer-platform/commit/908878cb05ec1a279022bcedecc1697c98586b2d))
* **payments:** BVNK off-ramp credits the counterparty's funding wallet ([#1969](https://github.com/solana-foundation/solana-developer-platform/pull/1969)) ([6f6fdb6](https://github.com/solana-foundation/solana-developer-platform/commit/6f6fdb6ff94258a2010044f2106364d9ee9f542b))
* **earn:** add WisdomTree integration ([#1593](https://github.com/solana-foundation/solana-developer-platform/pull/1593)) ([27e53c4](https://github.com/solana-foundation/solana-developer-platform/commit/27e53c4e7c056dc4bde71eeec57b501f0253227a))
* **payments:** BVNK on-ramp via reference-matched pay-ins and a reconciler payout ([#1929](https://github.com/solana-foundation/solana-developer-platform/pull/1929)) ([fa92c9c](https://github.com/solana-foundation/solana-developer-platform/commit/fa92c9c69a29d72d33c26e60d813079162399aaa))
* **earn:** support Veda queued withdrawals end to end ([#1942](https://github.com/solana-foundation/solana-developer-platform/pull/1942)) ([ac632aa](https://github.com/solana-foundation/solana-developer-platform/commit/ac632aaaa89a4ba9ae5a67a43a08f925f7012c8b))
* **earn:** harden mainnet embedded yield execution ([#1939](https://github.com/solana-foundation/solana-developer-platform/pull/1939)) ([e6c6f89](https://github.com/solana-foundation/solana-developer-platform/commit/e6c6f897a3b20af30c97433f47a65bb10942089a))
* **earn:** let a keyless caller pick the shelf ([#1937](https://github.com/solana-foundation/solana-developer-platform/pull/1937)) ([2ea320d](https://github.com/solana-foundation/solana-developer-platform/commit/2ea320dc0298ea1f440182bc050a46171b795dc4))
* **earn:** finish movements at Solana confirmation ([#1930](https://github.com/solana-foundation/solana-developer-platform/pull/1930)) ([a3fb4b6](https://github.com/solana-foundation/solana-developer-platform/commit/a3fb4b6d35e38ef65e1d9704860955ecead4b890))
* **dvp:** record every escrow transfer per leg, and read leg state from it ([#1865](https://github.com/solana-foundation/solana-developer-platform/pull/1865)) ([2a27df6](https://github.com/solana-foundation/solana-developer-platform/commit/2a27df661a00c178e379c69341a5613da7885306))
* **dvp:** gate funding and settlement on wallet policy ([#1927](https://github.com/solana-foundation/solana-developer-platform/pull/1927)) ([72806ec](https://github.com/solana-foundation/solana-developer-platform/commit/72806ecc55714ef12793c2cd50ff478450239fab))
* **web:** HOO-776 BYOK Custody Dashboard ([#1895](https://github.com/solana-foundation/solana-developer-platform/pull/1895)) ([7b174d0](https://github.com/solana-foundation/solana-developer-platform/commit/7b174d0000eaca024180c7f75b4c8e5fe24379c1))
* **dvp:** record fund, reclaim, settle and cancel in the audit ledger ([#1921](https://github.com/solana-foundation/solana-developer-platform/pull/1921)) ([57e7a43](https://github.com/solana-foundation/solana-developer-platform/commit/57e7a437f07197215d493c4714925091b823e232))
* **embedded-yield-bank:** rework Northstar into a one-strategy checking and savings demo ([#1915](https://github.com/solana-foundation/solana-developer-platform/pull/1915)) ([be980f7](https://github.com/solana-foundation/solana-developer-platform/commit/be980f7f168cda71cb0c0718e6757b083db0301d))
* **payments:** re-arm parked ramp webhook events after a release ([#1892](https://github.com/solana-foundation/solana-developer-platform/pull/1892)) ([16329a1](https://github.com/solana-foundation/solana-developer-platform/commit/16329a1080be08e608a0d80e87ca1219b3c1abd1))

### Bug Fixes

* **markets:** sanitize the slippage default baked into copied Earn sn… ([#2004](https://github.com/solana-foundation/solana-developer-platform/pull/2004)) ([de59a16](https://github.com/solana-foundation/solana-developer-platform/commit/de59a165c3c0bb6e212c1e740d2ba06371348a07))
* **custody:** evict failed signer construction from the keychain cache ([#1995](https://github.com/solana-foundation/solana-developer-platform/pull/1995)) ([aad83db](https://github.com/solana-foundation/solana-developer-platform/commit/aad83dbe95bf7dda7ac9a43c4ba90efdcd945c3c))
* **rpc:** classify transient failures from the HTTP status code ([#1998](https://github.com/solana-foundation/solana-developer-platform/pull/1998)) ([fce6692](https://github.com/solana-foundation/solana-developer-platform/commit/fce6692d51cbfa7247fe1c250a262f9e0709be61))
* **embedded-yield:** enable bank demo deposits ([#1991](https://github.com/solana-foundation/solana-developer-platform/pull/1991)) ([1e86a7a](https://github.com/solana-foundation/solana-developer-platform/commit/1e86a7ace5a030e03c03e8de940682851835ec3e))
* **security:** close credential-key redaction gaps and harden secret … ([#1990](https://github.com/solana-foundation/solana-developer-platform/pull/1990)) ([c4e4342](https://github.com/solana-foundation/solana-developer-platform/commit/c4e434288393523bd38f13cc230ec0b16c91d21f))
* **sdp:** repo-wide audit fixes ([#1964](https://github.com/solana-foundation/solana-developer-platform/pull/1964)) ([4859b7b](https://github.com/solana-foundation/solana-developer-platform/commit/4859b7b77330fea4ff07323d54809be5751f1891))
* **earn:** validate the summary seam and align the published deposit … ([#1960](https://github.com/solana-foundation/solana-developer-platform/pull/1960)) ([f085778](https://github.com/solana-foundation/solana-developer-platform/commit/f085778faeb4e44f1408fb3ca6377949c9846f82))
* **earn:** separate provider-order finality from settlement ([#1959](https://github.com/solana-foundation/solana-developer-platform/pull/1959)) ([b17b7df](https://github.com/solana-foundation/solana-developer-platform/commit/b17b7dfc37feb92c6517aff73b0a33b024fe9157))
* **earn:** stop asking devnet Kamino for a share floor, and make simulation errors readable ([#1947](https://github.com/solana-foundation/solana-developer-platform/pull/1947)) ([4f7bcdb](https://github.com/solana-foundation/solana-developer-platform/commit/4f7bcdb24f0596d613107b42d77b03811c09a982))
* **earn:** address review findings on the queued-withdrawal surfaces ([#1944](https://github.com/solana-foundation/solana-developer-platform/pull/1944)) ([125e529](https://github.com/solana-foundation/solana-developer-platform/commit/125e5293fb8fd6790927e4ee5f1e2a955c484cbb))
* **dvp:** catalogue assets in the create wizard, and payouts named like parties ([#1948](https://github.com/solana-foundation/solana-developer-platform/pull/1948)) ([9afd520](https://github.com/solana-foundation/solana-developer-platform/commit/9afd52052f33956a244213a75a455f9005f932c7))
* **web:** tell the DvP mint pickers that a pasted mint address works ([#1945](https://github.com/solana-foundation/solana-developer-platform/pull/1945)) ([91075be](https://github.com/solana-foundation/solana-developer-platform/commit/91075be20026708368e8363be74bcb3ef5a2f657))
* improve Embedded Yield transfer feedback ([#1943](https://github.com/solana-foundation/solana-developer-platform/pull/1943)) ([8ad37a4](https://github.com/solana-foundation/solana-developer-platform/commit/8ad37a4d357b4ee6942c7cfad37e8c479b32dc1d))
* **earn:** gate the Markets earn alias routes on the earn flag ([#1938](https://github.com/solana-foundation/solana-developer-platform/pull/1938)) ([74e955f](https://github.com/solana-foundation/solana-developer-platform/commit/74e955f547fe15e2d7402f677cbd884e6b12e21d))
* **earn:** publish the deposit floor rule the build enforces ([#1935](https://github.com/solana-foundation/solana-developer-platform/pull/1935)) ([bd9c54e](https://github.com/solana-foundation/solana-developer-platform/commit/bd9c54e80d6e88da4f8d2cd043148f5412ab286d))
* **approvals:** hide decisions from the requester, and show what execution did ([#1841](https://github.com/solana-foundation/solana-developer-platform/pull/1841)) ([04c6436](https://github.com/solana-foundation/solana-developer-platform/commit/04c6436c6f7939f35ffe8916711fd7ed9b3dc2a2))
* **earn:** meter keyed external-wallet deposit builds against paid RPC ([#1934](https://github.com/solana-foundation/solana-developer-platform/pull/1934)) ([8cd9afb](https://github.com/solana-foundation/solana-developer-platform/commit/8cd9afbb1bf2d051e528599bdcd5d2670c27bb5d))
* **earn:** scrub provider error prose at the sdp-earn fetch seam ([#1932](https://github.com/solana-foundation/solana-developer-platform/pull/1932)) ([3c17c59](https://github.com/solana-foundation/solana-developer-platform/commit/3c17c594f3157ddeffda1b2a5f0783b3f6fe3c74))
* **dvp:** refuse mints SDP can't settle, and stop the create page waiting on balances ([#1864](https://github.com/solana-foundation/solana-developer-platform/pull/1864)) ([f7ce7d4](https://github.com/solana-foundation/solana-developer-platform/commit/f7ce7d462f9b763660a5dff6ff81d7e477d82e4b))
* **payments:** show a payment held for approval as waiting, and send it under one key ([#1870](https://github.com/solana-foundation/solana-developer-platform/pull/1870)) ([dd92ea6](https://github.com/solana-foundation/solana-developer-platform/commit/dd92ea65bad0d0e80ae443db9642a770d78c744d))
* **embedded-yield-bank:** address review findings from #1915 ([#1916](https://github.com/solana-foundation/solana-developer-platform/pull/1916)) ([7699347](https://github.com/solana-foundation/solana-developer-platform/commit/76993474bc5518d3db63c46860e1bc2fa416262a))
* **earn:** replay a kept idempotency key's floor on ambiguous-failure retries ([#1912](https://github.com/solana-foundation/solana-developer-platform/pull/1912)) ([a45de1c](https://github.com/solana-foundation/solana-developer-platform/commit/a45de1c9e77ba9c13219c7824f01524db020fd49))
* **earn:** gate Kamino allocations BFF on the strategy catalogue allowlist ([#1834](https://github.com/solana-foundation/solana-developer-platform/pull/1834)) ([0170ef4](https://github.com/solana-foundation/solana-developer-platform/commit/0170ef459a776c227627904a266fe8932bb14319))
* **earn:** canonicalize withdraw idempotency signature and lock submit ([#1911](https://github.com/solana-foundation/solana-developer-platform/pull/1911)) ([761da54](https://github.com/solana-foundation/solana-developer-platform/commit/761da5453d05c7a4a96912b82879a263fa82f789))
* **custody:** verify empty Privy applications without limit=1 ([#1908](https://github.com/solana-foundation/solana-developer-platform/pull/1908)) ([f6d115f](https://github.com/solana-foundation/solana-developer-platform/commit/f6d115f87f41d543664c8c31b9e440b4f28d3c71))
* **policy:** compare the replay capability path with the query string included ([#1905](https://github.com/solana-foundation/solana-developer-platform/pull/1905)) ([b4d0d3a](https://github.com/solana-foundation/solana-developer-platform/commit/b4d0d3ac77e121066d1f52247adb043196cae81e))

### Performance Improvements

* **dvp:** fetch close-transaction history pages with bounded concurr… ([#2003](https://github.com/solana-foundation/solana-developer-platform/pull/2003)) ([fea4c19](https://github.com/solana-foundation/solana-developer-platform/commit/fea4c19b82b02ebb7d8b79930b6bf504debcc41a))
* **web:** ship only the English catalog in the client bundle ([#1988](https://github.com/solana-foundation/solana-developer-platform/pull/1988)) ([814e7d9](https://github.com/solana-foundation/solana-developer-platform/commit/814e7d9fecab658f452a38bee474b2d9f21a269f))
* **earn:** speed up Earn and treasury hot paths ([43d63fc](https://github.com/solana-foundation/solana-developer-platform/commit/43d63fce2aa882a83d15bed1a19154c03767a747))
* **sdp-web:** overlap persisted-transfers fetch with the wallet list ([#1975](https://github.com/solana-foundation/solana-developer-platform/pull/1975)) ([8168746](https://github.com/solana-foundation/solana-developer-platform/commit/8168746471a1e5f52d7a44574b62e7bac6c5b441))
* **payments:** parallelize independent reads in observed transfers listing ([#1962](https://github.com/solana-foundation/solana-developer-platform/pull/1962)) ([40a4a17](https://github.com/solana-foundation/solana-developer-platform/commit/40a4a179bbfb1cb5e8111c5514583f60b85206db))
* **dvp:** read a trade page's funding claims in one query ([#1956](https://github.com/solana-foundation/solana-developer-platform/pull/1956)) ([891c6b9](https://github.com/solana-foundation/solana-developer-platform/commit/891c6b93cd792cf396a139af72209401e68d95e3))
* **api:** batch private-channel deposit/withdrawal status polls ([#1941](https://github.com/solana-foundation/solana-developer-platform/pull/1941)) ([ac38590](https://github.com/solana-foundation/solana-developer-platform/commit/ac385900d618c0f4738b5d4ae745d3e168109a6e))
* **payments:** cache immutable observed-transfer transaction bodies ([#1931](https://github.com/solana-foundation/solana-developer-platform/pull/1931)) ([335d864](https://github.com/solana-foundation/solana-developer-platform/commit/335d86440123c70dc143d632981bd160315734ed))
* **dashboard:** faster wallet balances, cached token prices, and Home activity that doesn't wait on one wallet ([#1839](https://github.com/solana-foundation/solana-developer-platform/pull/1839)) ([6cbbd4a](https://github.com/solana-foundation/solana-developer-platform/commit/6cbbd4a63f3115d78d1e6e155f75c17006826274))
* **payments:** batch recurring-payment collection rows with bounded concurrency ([#1914](https://github.com/solana-foundation/solana-developer-platform/pull/1914)) ([b3d972c](https://github.com/solana-foundation/solana-developer-platform/commit/b3d972c29d904ee764b49baf05353a26d30f6a32))
* **payments:** parallelize independent balance fetches in getWalletBalances ([#1910](https://github.com/solana-foundation/solana-developer-platform/pull/1910)) ([3e6e05b](https://github.com/solana-foundation/solana-developer-platform/commit/3e6e05bc03743e26fbae40a62319c05821fd88de))

### Documentation

* **earn:** align documentation with current contract ([#1992](https://github.com/solana-foundation/solana-developer-platform/pull/1992)) ([878f126](https://github.com/solana-foundation/solana-developer-platform/commit/878f1269443c6797aadfa4cbb80679cadda8eb74))
* **docs:** add missing RPC provider logos ([#1968](https://github.com/solana-foundation/solana-developer-platform/pull/1968)) ([ba73ddd](https://github.com/solana-foundation/solana-developer-platform/commit/ba73ddd1dba8c790bf3adc86b4e9a16fca6bea11))

### Refactors

* **payments:** move transfer batches into a routes/payments/transfer-batches sub-app ([#2001](https://github.com/solana-foundation/solana-developer-platform/pull/2001)) ([3180696](https://github.com/solana-foundation/solana-developer-platform/commit/3180696b4d7bb727082a70539cd5a24230e46118))
* **payments:** resolve expired signature-bearing rows through one archival path ([#1994](https://github.com/solana-foundation/solana-developer-platform/pull/1994)) ([ee0e616](https://github.com/solana-foundation/solana-developer-platform/commit/ee0e616c2df662e53c9b79c714bde8dff1ed743e))
* **payments:** move transfers into a routes/payments/transfers sub-app ([#1993](https://github.com/solana-foundation/solana-developer-platform/pull/1993)) ([840cfa3](https://github.com/solana-foundation/solana-developer-platform/commit/840cfa3d73f4bc310e28ce2a69e57c588a5febc0))
* **web:** split the counterparty detail workspace into provider-accounts and transactions files ([#1970](https://github.com/solana-foundation/solana-developer-platform/pull/1970)) ([1c43f21](https://github.com/solana-foundation/solana-developer-platform/commit/1c43f211e8f6d25b25968840323e0d680eab39b8))
* **web:** make the token GET the canonical issuance proxy and fan out authority wallets on the client ([#1982](https://github.com/solana-foundation/solana-developer-platform/pull/1982)) ([fcb4bf3](https://github.com/solana-foundation/solana-developer-platform/commit/fcb4bf39e7174e919e0845b5d8925e6f85ce24ef))
* **markets:** name the shared 400 envelope, toast position, status labels and English test provider once ([#1976](https://github.com/solana-foundation/solana-developer-platform/pull/1976)) ([1d963a0](https://github.com/solana-foundation/solana-developer-platform/commit/1d963a000c806d70dd09d3ec3b1d2e9c7edc32f1))
* **markets:** name the shared strict-query, decimal-sort and error-note rules once ([#1963](https://github.com/solana-foundation/solana-developer-platform/pull/1963)) ([c0e34de](https://github.com/solana-foundation/solana-developer-platform/commit/c0e34de32a3918cb4e0d817fd404a4d4a86bc823))
* **markets:** name the shared slippage, share-intent and status-filter rules once ([#1957](https://github.com/solana-foundation/solana-developer-platform/pull/1957)) ([bb1976e](https://github.com/solana-foundation/solana-developer-platform/commit/bb1976e36cdb276177bd60b7e867b12b541698e1))
* **earn:** simplify Treasury withdrawal UX ([#1958](https://github.com/solana-foundation/solana-developer-platform/pull/1958)) ([ec677b0](https://github.com/solana-foundation/solana-developer-platform/commit/ec677b09357900e63fb86a9deb6c2778d56655ea))
* **markets:** name the vault-outcome, position-name and dvp-gate… ([#1940](https://github.com/solana-foundation/solana-developer-platform/pull/1940)) ([ce99dd8](https://github.com/solana-foundation/solana-developer-platform/commit/ce99dd8ef6ad2684d2b8bcee9d0bf18621581da6))
* **markets:** name shared paging, truncation and key-store rules once ([#1933](https://github.com/solana-foundation/solana-developer-platform/pull/1933)) ([de827ff](https://github.com/solana-foundation/solana-developer-platform/commit/de827ffeabf0e95bb85d7d1680860ff4d4a5c8a0))
* **markets:** retire dead surfaces and name shared rules once ([#1913](https://github.com/solana-foundation/solana-developer-platform/pull/1913)) ([213aba9](https://github.com/solana-foundation/solana-developer-platform/commit/213aba900ec02450fe18a33a2c3b9c401ad3f704))

### Maintenance

* **earn:** hold the whole Earn public surface until launch ([#2005](https://github.com/solana-foundation/solana-developer-platform/pull/2005)) ([5d4c0e4](https://github.com/solana-foundation/solana-developer-platform/commit/5d4c0e4c72accb86379e8adb34a8858577223559))
* make the scope-integrity and cross-surface scenario tests actua… ([#2002](https://github.com/solana-foundation/solana-developer-platform/pull/2002)) ([67c8689](https://github.com/solana-foundation/solana-developer-platform/commit/67c8689ec4e2174f84bc0c5c382eb1b6b3652611))
* **deps:** bump the solana group across 1 directory with 2 updates ([#1949](https://github.com/solana-foundation/solana-developer-platform/pull/1949)) ([e33d14f](https://github.com/solana-foundation/solana-developer-platform/commit/e33d14f832ab50cda19c2a9da351bb572c7a2589))
* make permanently-skipped and tautological tests actually test behavior ([#1989](https://github.com/solana-foundation/solana-developer-platform/pull/1989)) ([f3a950f](https://github.com/solana-foundation/solana-developer-platform/commit/f3a950f5c931a94180b9a394029fcae18337ba69))
* replace coverage autoUpdate with deliberate coarse floors ([#1985](https://github.com/solana-foundation/solana-developer-platform/pull/1985)) ([297cbcc](https://github.com/solana-foundation/solana-developer-platform/commit/297cbcc2bae327c547f192e8a4779ff24cae8ccc))
* **deploy:** hold prod merge deploys on pending migrations instead of failing the run ([#1980](https://github.com/solana-foundation/solana-developer-platform/pull/1980)) ([09b6fa5](https://github.com/solana-foundation/solana-developer-platform/commit/09b6fa54198241431f334241ea30c88e48a7241d))
* fix tests that pass for the wrong reason ([#1974](https://github.com/solana-foundation/solana-developer-platform/pull/1974)) ([ec30c3e](https://github.com/solana-foundation/solana-developer-platform/commit/ec30c3e04a7219196a4c1a2bfc1d697076e956b3))
* **api:** no-op migration to probe the prod merge-deploy migration gate ([#1973](https://github.com/solana-foundation/solana-developer-platform/pull/1973)) ([ad84838](https://github.com/solana-foundation/solana-developer-platform/commit/ad84838666794d07127a68e4723041c5145d0580))
* deflake the shared-lease race assertion and add a browser e2e retry ([#1965](https://github.com/solana-foundation/solana-developer-platform/pull/1965)) ([71d9447](https://github.com/solana-foundation/solana-developer-platform/commit/71d94473f76ba4d99a908934502b68784dcfb78c))
* **treasury:** stop hand-copying the in-flight predicates the recovery filter reads ([#1961](https://github.com/solana-foundation/solana-developer-platform/pull/1961)) ([e2e2863](https://github.com/solana-foundation/solana-developer-platform/commit/e2e2863ef2be5212880a92bcc97370d4a566992d))
* **earn:** stop withdrawal-card and fingerprint tests passing for the wrong reason ([#1955](https://github.com/solana-foundation/solana-developer-platform/pull/1955)) ([da043f0](https://github.com/solana-foundation/solana-developer-platform/commit/da043f04fbaed0c68aa9832edac2a8a271fcdcca))
* **deps:** bump the minor-patch group across 1 directory with 29 updates ([#1883](https://github.com/solana-foundation/solana-developer-platform/pull/1883)) ([11990d0](https://github.com/solana-foundation/solana-developer-platform/commit/11990d014968943659cb365bbaba3aa979e0f6d8))
* **deps:** bump the actions group across 1 directory with 9 updates ([#1804](https://github.com/solana-foundation/solana-developer-platform/pull/1804)) ([8400cec](https://github.com/solana-foundation/solana-developer-platform/commit/8400cecc7bede8c90b75f751d9792162d29e3784))
* make green-for-the-wrong-reason tests actually test behavior ([#1936](https://github.com/solana-foundation/solana-developer-platform/pull/1936)) ([f37fd04](https://github.com/solana-foundation/solana-developer-platform/commit/f37fd04cc924b773c219e356709b75c87e32e8bb))

### Other Changes

* Revert "ci(api): no-op migration to probe the prod merge-deploy migration gat…" ([#1977](https://github.com/solana-foundation/solana-developer-platform/pull/1977)) ([9d6b64d](https://github.com/solana-foundation/solana-developer-platform/commit/9d6b64d4f3bb0765e7cdfbee0907d8f6c46acda4))
* **earn:** unify slippage settings disclosure ([#1967](https://github.com/solana-foundation/solana-developer-platform/pull/1967)) ([35a9974](https://github.com/solana-foundation/solana-developer-platform/commit/35a9974108b5894cf99cf1755196b7474d98a855))

## [0.79.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.78.0...v0.79.0) (2026-09-17)

### ⚠ BREAKING CHANGES

* **transactions:** meter the unified ledger and bound its search to prefixes ([#1873](https://github.com/solana-foundation/solana-developer-platform/pull/1873)) ([3106ef4](https://github.com/solana-foundation/solana-developer-platform/commit/3106ef43bf7d342669b617dadbc7d6f72ddd75c9))

### Features

* **earn:** sponsor Earn vault movements on the movement's cluster (PRO-1738) ([#1877](https://github.com/solana-foundation/solana-developer-platform/pull/1877)) ([0d3ce29](https://github.com/solana-foundation/solana-developer-platform/commit/0d3ce29b8de176790da7707ba603834426d0c22d))
* **audit:** attribute wallet-policy rewrites and BVNK provisioning in the tamper-evident ledger ([#1866](https://github.com/solana-foundation/solana-developer-platform/pull/1866)) ([2e8b00a](https://github.com/solana-foundation/solana-developer-platform/commit/2e8b00ac6dfeae32c0ad0941a89f0cedfd36346a))
* **issuance:** gate on-chain token metadata updates behind wallet-operation policy ([#1868](https://github.com/solana-foundation/solana-developer-platform/pull/1868)) ([86e8662](https://github.com/solana-foundation/solana-developer-platform/commit/86e8662b26120203ddee9634f4e7c0e357d7eaa7))
* **payments:** confirm BVNK agreement signatures via webhook and advance to collection ([#1894](https://github.com/solana-foundation/solana-developer-platform/pull/1894)) ([8805762](https://github.com/solana-foundation/solana-developer-platform/commit/88057620a330306078c64ff3e22efd1f1e87393a))
* **web:** identify the playground key from the pasted secret, drop the picker ([#1889](https://github.com/solana-foundation/solana-developer-platform/pull/1889)) ([aac7dc7](https://github.com/solana-foundation/solana-developer-platform/commit/aac7dc776ed88f059a81c5a0ca0eea090580e63c))
* **custody:** audit BYOK credential lifecycle attempts ([#1891](https://github.com/solana-foundation/solana-developer-platform/pull/1891)) ([01860e7](https://github.com/solana-foundation/solana-developer-platform/commit/01860e7d5a3f6f42c8a1e87f1749269744a4980a))
* **custody:** audit Connection wallet creation and default selection ([#1890](https://github.com/solana-foundation/solana-developer-platform/pull/1890)) ([c45aefe](https://github.com/solana-foundation/solana-developer-platform/commit/c45aefe49eb7947c5cb98d2fe2baf73b92f3eeb1))
* **issuance:** gate deploy and allowlist mutations behind wallet-operation policy ([#1859](https://github.com/solana-foundation/solana-developer-platform/pull/1859)) ([fb071ed](https://github.com/solana-foundation/solana-developer-platform/commit/fb071ed13d1608fda65a781a4bd5dcecb3e29e03))
* **payments:** move BVNK agreements to v1 sessions with checklist consent ([#1886](https://github.com/solana-foundation/solana-developer-platform/pull/1886)) ([7123fcd](https://github.com/solana-foundation/solana-developer-platform/commit/7123fcdebaf583ab22ddbba698e397d52e9721a9))

### Bug Fixes

* **release:** render reverts, and stop announcing what they undo ([#1906](https://github.com/solana-foundation/solana-developer-platform/pull/1906)) ([827d52e](https://github.com/solana-foundation/solana-developer-platform/commit/827d52e875968f8104118dc4dff608066e2a2b36))
* **embedded-yield-bank:** serve page shell dynamically to avoid shared caching ([#1907](https://github.com/solana-foundation/solana-developer-platform/pull/1907)) ([8290fdd](https://github.com/solana-foundation/solana-developer-platform/commit/8290fdd96481b85e44e5d1865a702af7c8e62703))
* **security:** render issuer token logos only from credential-free ht… ([#1904](https://github.com/solana-foundation/solana-developer-platform/pull/1904)) ([891a344](https://github.com/solana-foundation/solana-developer-platform/commit/891a344874c95a288aef193c59b787088dff01ef))
* **ramps:** pin BVNK rail support to the sandbox fiat set (USD, EUR) ([#1903](https://github.com/solana-foundation/solana-developer-platform/pull/1903)) ([2cf9d77](https://github.com/solana-foundation/solana-developer-platform/commit/2cf9d775fe7e9d6a8f71e255952e6d24b3ed3dce))
* **rpc:** mask credential-shaped path segments and pin the rebinding guarantee (HOO-1009) ([#1893](https://github.com/solana-foundation/solana-developer-platform/pull/1893)) ([de440ea](https://github.com/solana-foundation/solana-developer-platform/commit/de440ea993eac3ebd8d45db257bcd8a054b0c416))
* **transactions:** meter the unified ledger and bound its search to prefixes ([#1873](https://github.com/solana-foundation/solana-developer-platform/pull/1873)) ([3106ef4](https://github.com/solana-foundation/solana-developer-platform/commit/3106ef43bf7d342669b617dadbc7d6f72ddd75c9))
* **release:** read a breaking change from a footer, not from prose ([#1900](https://github.com/solana-foundation/solana-developer-platform/pull/1900)) ([fe37f59](https://github.com/solana-foundation/solana-developer-platform/commit/fe37f595ea122a10132a004e3b5aa89b074738b8))
* **ramps:** stop retrying webhook events that can never apply ([#1897](https://github.com/solana-foundation/solana-developer-platform/pull/1897)) ([43307d8](https://github.com/solana-foundation/solana-developer-platform/commit/43307d8877ca3f44cba3e2e44be2b1875dccdc38))
* **release:** surface breaking changes in the changelog (HOO-1662) ([#1888](https://github.com/solana-foundation/solana-developer-platform/pull/1888)) ([f87bb92](https://github.com/solana-foundation/solana-developer-platform/commit/f87bb92d2d7cc5fccabae6ec836cbd0c9b39006c))
* **api-keys:** close the per-key policy control-plane escalation axes ([#1862](https://github.com/solana-foundation/solana-developer-platform/pull/1862)) ([68a34f5](https://github.com/solana-foundation/solana-developer-platform/commit/68a34f596d04c05d476e46f99d268ff48faa1aa3))
* **issuance:** issuance hardening ([#1887](https://github.com/solana-foundation/solana-developer-platform/pull/1887)) ([e6ffea2](https://github.com/solana-foundation/solana-developer-platform/commit/e6ffea2dfa1bc3a0181f7f88ade3c205095e1726))
* **dvp:** one close at a time per trade, and a fair, cheaper reconciler sweep ([#1845](https://github.com/solana-foundation/solana-developer-platform/pull/1845)) ([339e811](https://github.com/solana-foundation/solana-developer-platform/commit/339e8117724375ab8bb95d808f2c5b45e44e97f4))
* **transactions:** omit the payment detail self-link ([#1875](https://github.com/solana-foundation/solana-developer-platform/pull/1875)) ([ea2db58](https://github.com/solana-foundation/solana-developer-platform/commit/ea2db588b4d10bc0c01709982fc63f2bbca08236))
* **dashboard:** keep cached reads, progress and estimates responsive ([#1874](https://github.com/solana-foundation/solana-developer-platform/pull/1874)) ([802077d](https://github.com/solana-foundation/solana-developer-platform/commit/802077d5bed09a85c13a322c9bf1f24397252da2))
* **web:** require playground API key secret ([#1884](https://github.com/solana-foundation/solana-developer-platform/pull/1884)) ([8eee4d7](https://github.com/solana-foundation/solana-developer-platform/commit/8eee4d7bed7c0a74047408df3e1eb9b1113df571))

### Refactors

* **markets:** delete dead earn/dvp code and name shared rules once ([#1902](https://github.com/solana-foundation/solana-developer-platform/pull/1902)) ([8fce883](https://github.com/solana-foundation/solana-developer-platform/commit/8fce883785cce1220179dff785a19ac682df2e54))
* **example:** move Embedded Yield demo to Next.js ([#1898](https://github.com/solana-foundation/solana-developer-platform/pull/1898)) ([2f5e03a](https://github.com/solana-foundation/solana-developer-platform/commit/2f5e03aa37165b4cc0786f54880d54e6f5ee5bd7))

## [0.78.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.77.0...v0.78.0) (2026-09-17)

### Features

* **earn:** derive vault deposit environments from each provider's deployed clusters (PRO-1986) ([#1876](https://github.com/solana-foundation/solana-developer-platform/pull/1876)) ([7ae1ae0](https://github.com/solana-foundation/solana-developer-platform/commit/7ae1ae0e105b1a8122fe1e3900ec6ca0a3cd240b))
* **earn:** volume caps ADR 0004, velocity policy rules ([e81fa40](https://github.com/solana-foundation/solana-developer-platform/commit/e81fa4027e7f9feceb7d726a2ced5ecf8e0fe30f))
* **earn:** pin Kora allowed_tokens to the deposit set and watch PYUSD/USDG mint hooks (PRO-1962) ([#1842](https://github.com/solana-foundation/solana-developer-platform/pull/1842)) ([81589d3](https://github.com/solana-foundation/solana-developer-platform/commit/81589d3f0f0d039d675e66c575057bea5c2cb81a))
* **earn:** make Embedded Yield copy-and-go ([#1846](https://github.com/solana-foundation/solana-developer-platform/pull/1846)) ([4d9e6a9](https://github.com/solana-foundation/solana-developer-platform/commit/4d9e6a9661e2991c0ab9e5b5f199fc73f7c81b43))
* **payments:** persist ramp webhook events before the ack and replay unapplied ones ([#1857](https://github.com/solana-foundation/solana-developer-platform/pull/1857)) ([b5462da](https://github.com/solana-foundation/solana-developer-platform/commit/b5462da25d0f9798d6770d8504b4b4486aadb40e))
* **payments:** admit transfers to the tamper-evident audit ledger ([#1855](https://github.com/solana-foundation/solana-developer-platform/pull/1855)) ([92ee42f](https://github.com/solana-foundation/solana-developer-platform/commit/92ee42f08a31bb2e9972f7e11d694891172584f0))

### Bug Fixes

* **earn:** align keyless OpenAPI authentication ([#1847](https://github.com/solana-foundation/solana-developer-platform/pull/1847)) ([8468325](https://github.com/solana-foundation/solana-developer-platform/commit/8468325a5ef384d3d4c783688a821f05ed5d80e2))
* **earn:** apply 0101 on Cloud SQL without a function-level SET ([#1872](https://github.com/solana-foundation/solana-developer-platform/pull/1872)) ([6954d66](https://github.com/solana-foundation/solana-developer-platform/commit/6954d66564c497b38c9759e9bafbda98aa3e88f1))
* **earn:** address PR 1781 review findings ([#1869](https://github.com/solana-foundation/solana-developer-platform/pull/1869)) ([6d052a1](https://github.com/solana-foundation/solana-developer-platform/commit/6d052a1dd7e19ca9f02662f6502ae4350988d276))
* **ci:** drop the caller-side concurrency group that deadlocked label-triggered dev deploys ([#1848](https://github.com/solana-foundation/solana-developer-platform/pull/1848)) ([ccbe3ca](https://github.com/solana-foundation/solana-developer-platform/commit/ccbe3ca36e9f58ac6de46d724bd656ebd6aa8cef))

### Documentation

* **earn:** fix deposit gate order docstrings after minSharesOut reorder ([#1879](https://github.com/solana-foundation/solana-developer-platform/pull/1879)) ([f3ca35e](https://github.com/solana-foundation/solana-developer-platform/commit/f3ca35e922c78d383fcec87fb0b54c1047c2ba05))

### Refactors

* **payments:** move BVNK client and webhook handling onto zod schemas ([#1882](https://github.com/solana-foundation/solana-developer-platform/pull/1882)) ([cf081fc](https://github.com/solana-foundation/solana-developer-platform/commit/cf081fc7268a4256b78b46234009eadddc649b88))
* **custody:** retire legacy raw signing stack ([#1880](https://github.com/solana-foundation/solana-developer-platform/pull/1880)) ([6249e77](https://github.com/solana-foundation/solana-developer-platform/commit/6249e77eb29415fed8bb83ffa7be6b4ba931dc47))
* **solana:** remove unused Token-2022 helpers ([#1878](https://github.com/solana-foundation/solana-developer-platform/pull/1878)) ([f8b953a](https://github.com/solana-foundation/solana-developer-platform/commit/f8b953acd76f062c747600658ba6d46da64dd540))
* **markets:** dedupe quote notices, floors, tones and route helpers ([#1867](https://github.com/solana-foundation/solana-developer-platform/pull/1867)) ([590ca0a](https://github.com/solana-foundation/solana-developer-platform/commit/590ca0a8f6b6f428cdb5ae2af8b697669931f3bc))
* **payments:** split BVNK client into currencies and schemas modules and drop the egress proxy ([#1863](https://github.com/solana-foundation/solana-developer-platform/pull/1863)) ([fea4f5d](https://github.com/solana-foundation/solana-developer-platform/commit/fea4f5d557b4b80e3f6e5a12e1307ad9a95bf9be))
* **issuance:** retire legacy token workspace ([#1858](https://github.com/solana-foundation/solana-developer-platform/pull/1858)) ([9bb1f17](https://github.com/solana-foundation/solana-developer-platform/commit/9bb1f17537fe6b1f5f18ff5e2df0e2bada396dfa))

## [0.77.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.76.0...v0.77.0) (2026-09-16)

### Features

* **payments:** BVNK agreements-first onboarding with US state select and in-step verification ([#1860](https://github.com/solana-foundation/solana-developer-platform/pull/1860)) ([029bb4a](https://github.com/solana-foundation/solana-developer-platform/commit/029bb4ac2ff264740c0dbb2ecd9a5a44c5dc4c35))
* **wallets:** support BYOK wallets in dashboard operations ([#1843](https://github.com/solana-foundation/solana-developer-platform/pull/1843)) ([6620966](https://github.com/solana-foundation/solana-developer-platform/commit/6620966e328a83d15e514ac9aa0a7e4733ab8bcf))
* **issuance:** gate freeze, unfreeze, pause, and unpause behind wallet-operation policy ([#1827](https://github.com/solana-foundation/solana-developer-platform/pull/1827)) ([2954483](https://github.com/solana-foundation/solana-developer-platform/commit/2954483fc83fb7c7c75dba039b786e33c29280b9))
* **private-channels:** authorize the exact custody wallet before signing and replay ([#1792](https://github.com/solana-foundation/solana-developer-platform/pull/1792)) ([07a7235](https://github.com/solana-foundation/solana-developer-platform/commit/07a7235dfb8270a0257856c18e8ed07ee22b6046))
* **payments:** add a currency requirement field kind mirroring country ([#1849](https://github.com/solana-foundation/solana-developer-platform/pull/1849)) ([7896f0c](https://github.com/solana-foundation/solana-developer-platform/commit/7896f0c38472fc78c52d33bc747dd91bfaf3ce54))
* **payments:** unify the transactions ledger across modules ([#1818](https://github.com/solana-foundation/solana-developer-platform/pull/1818)) ([9861f57](https://github.com/solana-foundation/solana-developer-platform/commit/9861f575a2d8e91d0f39e8fb5b72552253486ee7))
* **earn:** show the issuer-published USDY rate on the Ondo strategy row ([#1844](https://github.com/solana-foundation/solana-developer-platform/pull/1844)) ([790eac0](https://github.com/solana-foundation/solana-developer-platform/commit/790eac0b2ca7e50f8825a716ebb41fd558a04442))
* **earn:** open API to keyless integrations ([#1807](https://github.com/solana-foundation/solana-developer-platform/pull/1807)) ([0c06caa](https://github.com/solana-foundation/solana-developer-platform/commit/0c06caa2a04661c8a6a044686369310462c29bf8))
* **earn:** omit ownerAddresses from the positions summary by default (PRO-1908) ([#1840](https://github.com/solana-foundation/solana-developer-platform/pull/1840)) ([b97c9f3](https://github.com/solana-foundation/solana-developer-platform/commit/b97c9f3a2d168f879a058b36f8ebdc79dad911e7))
* **earn:** simplify the Embedded Yield empty state and integration page ([#1831](https://github.com/solana-foundation/solana-developer-platform/pull/1831)) ([531ae5a](https://github.com/solana-foundation/solana-developer-platform/commit/531ae5a5afe7d23ee9fc55b39923194efc431250))
* **dvp:** settle window, plain refusals, reclaim, and rebuilt trade skeletons ([#1795](https://github.com/solana-foundation/solana-developer-platform/pull/1795)) ([0536766](https://github.com/solana-foundation/solana-developer-platform/commit/053676642a95744a614a444ed5f1bedf3b469a8b))
* **payments:** remove MagicBlock private transfers ([#1654](https://github.com/solana-foundation/solana-developer-platform/pull/1654)) ([d6a6472](https://github.com/solana-foundation/solana-developer-platform/commit/d6a6472a789d131a86d0db0472e34747337d786d))

### Bug Fixes

* **web:** network debug panel copies the path and gets a larger payload pane ([#1850](https://github.com/solana-foundation/solana-developer-platform/pull/1850)) ([b518919](https://github.com/solana-foundation/solana-developer-platform/commit/b5189190a71b6cdccff5e3047245b52bf71419ce))
* **payments:** hold wallet policy authoring to the api_admin key role ([#1828](https://github.com/solana-foundation/solana-developer-platform/pull/1828)) ([98c5184](https://github.com/solana-foundation/solana-developer-platform/commit/98c5184bbfd2f65dfe3086a594b5465797887cb0))
* **web:** stabilize loading after organization setup ([#1784](https://github.com/solana-foundation/solana-developer-platform/pull/1784)) ([50c26dd](https://github.com/solana-foundation/solana-developer-platform/commit/50c26dd7fa04eca19e02f187f65d2153b3a7bf81))
* **earn:** bound external-wallet positions pagination with a safety l… ([#1836](https://github.com/solana-foundation/solana-developer-platform/pull/1836)) ([6bc50e7](https://github.com/solana-foundation/solana-developer-platform/commit/6bc50e75da92100e8c19e815d8551b4da1cae1d1))
* **earn:** fail closed on over-scale slippage quotes ([#1838](https://github.com/solana-foundation/solana-developer-platform/pull/1838)) ([2aa2d58](https://github.com/solana-foundation/solana-developer-platform/commit/2aa2d58e84b2bfcdffdf7b6d3f65829efd107fb6))
* **security:** pin react-grab dev script to 0.2.0 with SRI ([#1835](https://github.com/solana-foundation/solana-developer-platform/pull/1835)) ([00cdb7d](https://github.com/solana-foundation/solana-developer-platform/commit/00cdb7dd150538551c61cd984242f5b663b77714))
* **ci:** announce every SDP deploy start and result, tokens-style ([#1832](https://github.com/solana-foundation/solana-developer-platform/pull/1832)) ([5092742](https://github.com/solana-foundation/solana-developer-platform/commit/5092742fad2ddaa673e53d8596f9e6220c73c7a3))
* **smoke:** assert the activity card renders rows or its empty state ([#1830](https://github.com/solana-foundation/solana-developer-platform/pull/1830)) ([6814642](https://github.com/solana-foundation/solana-developer-platform/commit/6814642f2903be5341e3a47bb9efa67509450010))
* **api-keys:** refuse self-service edits to control profiles and policy bindings ([#1826](https://github.com/solana-foundation/solana-developer-platform/pull/1826)) ([197d1b7](https://github.com/solana-foundation/solana-developer-platform/commit/197d1b74a501f930dd3e64fe57361e1b17e05e8b))
* **issuance:** deploy drafts with distinct authority wallets ([#1829](https://github.com/solana-foundation/solana-developer-platform/pull/1829)) ([93c9b4e](https://github.com/solana-foundation/solana-developer-platform/commit/93c9b4ea5c237c2b5a7343b0f025e7bf258bc0ee))
* **ci:** report a post-promotion canary failure as its own release status ([#1824](https://github.com/solana-foundation/solana-developer-platform/pull/1824)) ([002ec89](https://github.com/solana-foundation/solana-developer-platform/commit/002ec89eee88b28f3375d05a078f2765ab28c7ab))
* **smoke:** tolerate reseeded stage fixtures in the read-only smoke ([#1825](https://github.com/solana-foundation/solana-developer-platform/pull/1825)) ([d2b5d7f](https://github.com/solana-foundation/solana-developer-platform/commit/d2b5d7fa50cddfb0a856bb2ff19910ddfd1fcc8e))
* **custody:** require https on provider API base URLs ([#1806](https://github.com/solana-foundation/solana-developer-platform/pull/1806)) ([c271157](https://github.com/solana-foundation/solana-developer-platform/commit/c27115746fb89ffa34f12a842a40d25c40a4cd7b))
* **payments:** verify sponsor responses at the port seam and audit sponsored grants on /pay ([#1808](https://github.com/solana-foundation/solana-developer-platform/pull/1808)) ([f38621b](https://github.com/solana-foundation/solana-developer-platform/commit/f38621b4929201aea1d0cc71327f393832691a11))
* **ci:** notify stage deploy failures even while the prod switch is off ([#1819](https://github.com/solana-foundation/solana-developer-platform/pull/1819)) ([928609e](https://github.com/solana-foundation/solana-developer-platform/commit/928609e8c8ffccaef35820060fdef5cc2ae3dd30))
* **payments:** withdraw funding instructions once a ramp transfer is terminal ([#1816](https://github.com/solana-foundation/solana-developer-platform/pull/1816)) ([8ce7222](https://github.com/solana-foundation/solana-developer-platform/commit/8ce7222475070836a8f0dcd708ec9c97fabcebf6))

### Refactors

* **issuance:** retire unused Token-2022 operations ([#1851](https://github.com/solana-foundation/solana-developer-platform/pull/1851)) ([1365aad](https://github.com/solana-foundation/solana-developer-platform/commit/1365aad0edb28d1cac5ac88b5cb66a8671add5ab))
* remove unused dashboard modules and signer helpers ([#1854](https://github.com/solana-foundation/solana-developer-platform/pull/1854)) ([fc60909](https://github.com/solana-foundation/solana-developer-platform/commit/fc60909ef5a21e6f264e8830ea2b4f0e2be331c6))
* share Next.js container startup scripts ([#1853](https://github.com/solana-foundation/solana-developer-platform/pull/1853)) ([52fc606](https://github.com/solana-foundation/solana-developer-platform/commit/52fc606aa0f4bac355949db598c0c4ab1db35c1b))
* **markets:** dedupe base58 pattern, quote helpers, validators a… ([#1837](https://github.com/solana-foundation/solana-developer-platform/pull/1837)) ([db4fd3a](https://github.com/solana-foundation/solana-developer-platform/commit/db4fd3a2f814e8d364422f2277579a843b191d69))
* **payments:** canonical recurring statuses, Kit-native collection proofs, transactional money paths ([#1822](https://github.com/solana-foundation/solana-developer-platform/pull/1822)) ([54e79e8](https://github.com/solana-foundation/solana-developer-platform/commit/54e79e895afc9b10f21b550804f778ee2e40bdf0))
* **payments:** derive onchain transfer statuses once, use Kit over hand-rolled code, and hoist the transfer test fixtures ([#1820](https://github.com/solana-foundation/solana-developer-platform/pull/1820)) ([aaafe14](https://github.com/solana-foundation/solana-developer-platform/commit/aaafe1456ec37a8d03d0655e62b1bbfecf3bc293))

### Maintenance

* **web:** use null for the workspace scope fallback in ramps fixtures ([#1856](https://github.com/solana-foundation/solana-developer-platform/pull/1856)) ([db3a49f](https://github.com/solana-foundation/solana-developer-platform/commit/db3a49fdaac317625a9b1404572dcf5b7804269d))

## [0.76.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.75.0...v0.76.0) (2026-09-15)

### Features

* **earn:** Kamino vault allocations in Treasury strategies table (In… ([#1814](https://github.com/solana-foundation/solana-developer-platform/pull/1814)) ([d4e7a58](https://github.com/solana-foundation/solana-developer-platform/commit/d4e7a58bbfa922aba735774620781df5680d57b8))
* **earn:** hide Ethena PYUSD vaults from strategy reads ([#1812](https://github.com/solana-foundation/solana-developer-platform/pull/1812)) ([33b2eff](https://github.com/solana-foundation/solana-developer-platform/commit/33b2effe25e49604f87f70e7c1d04ff9115fff94))
* **earn:** remove the Ground provider and its data (PRO-1860) ([#1813](https://github.com/solana-foundation/solana-developer-platform/pull/1813)) ([b0e8418](https://github.com/solana-foundation/solana-developer-platform/commit/b0e841805b9ecafeb4060a9594b12e54f6755314))
* **earn:** Treasury devnet mainnet strategy intersection ([#1811](https://github.com/solana-foundation/solana-developer-platform/pull/1811)) ([30c887d](https://github.com/solana-foundation/solana-developer-platform/commit/30c887db925cd7624b79cda47fa7d34f568a45af))
* **custody:** admit the pinned wallet before a new approval ([#1790](https://github.com/solana-foundation/solana-developer-platform/pull/1790)) ([eb8b027](https://github.com/solana-foundation/solana-developer-platform/commit/eb8b027f7de4a9c2694996d85ef7f4448e2f6081))
* **earn:** surface Ondo USDY on mainnet (PRO-1832) ([#1810](https://github.com/solana-foundation/solana-developer-platform/pull/1810)) ([b5535d5](https://github.com/solana-foundation/solana-developer-platform/commit/b5535d5f2d179416622d3943a4e3059f2ede4f4e))
* **earn:** Ondo USDY provider, un-surfaced (PRO-1803) ([#1610](https://github.com/solana-foundation/solana-developer-platform/pull/1610)) ([7af2713](https://github.com/solana-foundation/solana-developer-platform/commit/7af2713eccf991d464b8d606879730345d8dfe22))
* **earn:** polish treasury vault interactions ([#1788](https://github.com/solana-foundation/solana-developer-platform/pull/1788)) ([c600033](https://github.com/solana-foundation/solana-developer-platform/commit/c600033b0096abfbe666a412014a76258e2f241d))
* **api:** bound the RPC relay to the Solana method surface with size, time and quota limits ([#1773](https://github.com/solana-foundation/solana-developer-platform/pull/1773)) ([20d9ded](https://github.com/solana-foundation/solana-developer-platform/commit/20d9dedcc6de3a15e4b869455d40fba9a58dccf8))
* **dvp:** admit the settlement authority on create, keep the authorized wallet on close ([#1791](https://github.com/solana-foundation/solana-developer-platform/pull/1791)) ([2b421ac](https://github.com/solana-foundation/solana-developer-platform/commit/2b421acc18855024bd399fb169cdbfab32bb14e5))
* **issuance:** meter the RPC-heavy prepare and supply-refresh routes ([#1765](https://github.com/solana-foundation/solana-developer-platform/pull/1765)) ([d63b153](https://github.com/solana-foundation/solana-developer-platform/commit/d63b1532beb7df4e2e4f231a358aeca2b9ef5f44))
* **api:** enforce the two-projects-per-org invariant at the DB and API-key boundary ([#1770](https://github.com/solana-foundation/solana-developer-platform/pull/1770)) ([cbc9486](https://github.com/solana-foundation/solana-developer-platform/commit/cbc9486bfaa85fc1e2a3447289236148bddcfa87))
* **web:** polish embedded yield and treasury flows ([#1767](https://github.com/solana-foundation/solana-developer-platform/pull/1767)) ([40ff947](https://github.com/solana-foundation/solana-developer-platform/commit/40ff9474e23b86c4d7198e4a65763c2679a36c2a))
* **dvp:** quieter party-mode toggle, buyer-first legs ([#1774](https://github.com/solana-foundation/solana-developer-platform/pull/1774)) ([726eed5](https://github.com/solana-foundation/solana-developer-platform/commit/726eed50efaa345c7bb34b5123d0d67b722d8f37))
* **helius-rings:** add retry provision for pending private wallets ([#1771](https://github.com/solana-foundation/solana-developer-platform/pull/1771)) ([7738ab1](https://github.com/solana-foundation/solana-developer-platform/commit/7738ab107b4d6e42f0fc5862d99c897586049f71))
* **earn:** quote Kamino trailing 7d APY on the shelf, carry spot as risk metadata (PRO-1922) ([#1780](https://github.com/solana-foundation/solana-developer-platform/pull/1780)) ([27607f1](https://github.com/solana-foundation/solana-developer-platform/commit/27607f17ae3c7ef73567d89c02c6d7552423a9d4))
* **web:** add sync-aware dashboard quick start ([#1740](https://github.com/solana-foundation/solana-developer-platform/pull/1740)) ([78a3692](https://github.com/solana-foundation/solana-developer-platform/commit/78a3692d7b3a12f2f77e7a623ff88e58a2e6f86e))
* **dvp:** sponsor trade creation fee and rent through Kora ([#1748](https://github.com/solana-foundation/solana-developer-platform/pull/1748)) ([8e514be](https://github.com/solana-foundation/solana-developer-platform/commit/8e514bed0dcebed35c4aa6bc370a700b425a5883))
* **helius-rings:** root shielded key derivation in custody ([#1754](https://github.com/solana-foundation/solana-developer-platform/pull/1754)) ([2651acc](https://github.com/solana-foundation/solana-developer-platform/commit/2651acc0a333f84adcd66998b6296c4ed3184cc0))

### Bug Fixes

* **release:** hold breaking changes to the minor line below 1.0 ([#1817](https://github.com/solana-foundation/solana-developer-platform/pull/1817)) ([8b0c2af](https://github.com/solana-foundation/solana-developer-platform/commit/8b0c2afe4e649bd4729a646ca2747a74631d16c7))
* **earn:** render Kamino allocations in the Information cell ([#1815](https://github.com/solana-foundation/solana-developer-platform/pull/1815)) ([027587f](https://github.com/solana-foundation/solana-developer-platform/commit/027587f89618f9946c650b6cd4a41f92f777ff4f))
* **earn:** keep Sandbox devnet strategies when the mainnet mirror fails ([#1809](https://github.com/solana-foundation/solana-developer-platform/pull/1809)) ([320b8f3](https://github.com/solana-foundation/solana-developer-platform/commit/320b8f398014a49e0b7ecf02438fa8d08a24bf25))
* **payments:** classify Kora rejections by their real error codes ([#1789](https://github.com/solana-foundation/solana-developer-platform/pull/1789)) ([5bc5da6](https://github.com/solana-foundation/solana-developer-platform/commit/5bc5da6fce77d4063331d2369c844e14f546ad0e))
* **db:** clear the surviving references that block the project consolidation cascade ([#1803](https://github.com/solana-foundation/solana-developer-platform/pull/1803)) ([c448a92](https://github.com/solana-foundation/solana-developer-platform/commit/c448a9249128ffacc30ac172d2e6991b6940c13f))
* **db:** lift the wallet-operations family check around the project consolidation delete ([#1802](https://github.com/solana-foundation/solana-developer-platform/pull/1802)) ([edf096d](https://github.com/solana-foundation/solana-developer-platform/commit/edf096db09cb57ea836f5efefdab0393e36d8e55))
* **redaction:** scrub end-user owner addresses and raw provider bodies (PRO-1868) ([#1787](https://github.com/solana-foundation/solana-developer-platform/pull/1787)) ([d47f8a0](https://github.com/solana-foundation/solana-developer-platform/commit/d47f8a083ce5c59471211418bb20c4aa48f05a51))
* **api-keys:** hold rotation, self-updates, and wallet grants to the actor's own privileges ([#1764](https://github.com/solana-foundation/solana-developer-platform/pull/1764)) ([d61c515](https://github.com/solana-foundation/solana-developer-platform/commit/d61c515c8ed7b0210746d6eedf1ccf1351add42b))
* **smoke:** retry external smoke tests twice ([#1775](https://github.com/solana-foundation/solana-developer-platform/pull/1775)) ([8751e71](https://github.com/solana-foundation/solana-developer-platform/commit/8751e717653806d4d3daa286004110f8d9a299a9))
* **helius-rings:** refuse non-reproducible custody signers, name them, and drop the seed cache ([#1785](https://github.com/solana-foundation/solana-developer-platform/pull/1785)) ([d847519](https://github.com/solana-foundation/solana-developer-platform/commit/d847519468521210b97cf1ac25b12796d89717f2))
* **api:** deliver workflow webhooks through the guarded egress transport ([#1777](https://github.com/solana-foundation/solana-developer-platform/pull/1777)) ([544dfc6](https://github.com/solana-foundation/solana-developer-platform/commit/544dfc66871a7f79fd642b6d5f4b8106273ccc06))
* **api:** workflow actions honor the token's freeze-support flag and operational status ([#1778](https://github.com/solana-foundation/solana-developer-platform/pull/1778)) ([c9bfa86](https://github.com/solana-foundation/solana-developer-platform/commit/c9bfa860ee8ac912ced07122dd161403d7361031))
* **web:** scope the Home skeleton to the Home page ([#1782](https://github.com/solana-foundation/solana-developer-platform/pull/1782)) ([82075a6](https://github.com/solana-foundation/solana-developer-platform/commit/82075a695da05f653f2b42cd7cd2a2641645ca29))
* **web:** give Helius Rings and the members redirect their own loading skeletons ([#1783](https://github.com/solana-foundation/solana-developer-platform/pull/1783)) ([3b9074b](https://github.com/solana-foundation/solana-developer-platform/commit/3b9074bab0b1f77e9524513bb953996dc5f7c6d2))
* **helius-rings:** pin custom-ring deploy to alpha.2 program ([#1779](https://github.com/solana-foundation/solana-developer-platform/pull/1779)) ([c5b2409](https://github.com/solana-foundation/solana-developer-platform/commit/c5b24090d5de65e3f9eac495de2fc929637d7520))
* **api:** classify literal-address hosts in the egress guard and at endpoint submission ([#1772](https://github.com/solana-foundation/solana-developer-platform/pull/1772)) ([36d886b](https://github.com/solana-foundation/solana-developer-platform/commit/36d886b1e55f7b025d7b50be13b7cb46f581c094))
* **dvp:** verify live terms before funding, harden settle preflight and close resolution ([#1763](https://github.com/solana-foundation/solana-developer-platform/pull/1763)) ([254f36b](https://github.com/solana-foundation/solana-developer-platform/commit/254f36b4c792bdf11ae8ee67b0ef6e89360b08f8))

### Maintenance

* **deps:** bump the solana group across 1 directory with 5 updates ([#1797](https://github.com/solana-foundation/solana-developer-platform/pull/1797)) ([090b480](https://github.com/solana-foundation/solana-developer-platform/commit/090b48048a7a2a7081bd23cc687ab68ee29fc17f))
* pass release inputs to deploy steps through the environment ([#1776](https://github.com/solana-foundation/solana-developer-platform/pull/1776)) ([8636969](https://github.com/solana-foundation/solana-developer-platform/commit/8636969283f9f0c75736803d4435b48369bfd800))
* **api,web:** remove in-app notifications and the workflow builder ([#1786](https://github.com/solana-foundation/solana-developer-platform/pull/1786)) ([f682342](https://github.com/solana-foundation/solana-developer-platform/commit/f6823427db34537b49109e18a15c668ec5482451))

## [0.75.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.74.0...v0.75.0) (2026-09-10)

### Features

* **custody:** add credential and connection deactivation ([#1692](https://github.com/solana-foundation/solana-developer-platform/pull/1692)) ([34c3ec9](https://github.com/solana-foundation/solana-developer-platform/commit/34c3ec900cdbeffd5256b5e008ca4a0fc7cf46fd))
* **web:** rebuild the DvP trade page around settling the trade ([#1749](https://github.com/solana-foundation/solana-developer-platform/pull/1749)) ([15a8c31](https://github.com/solana-foundation/solana-developer-platform/commit/15a8c31fdace83369d81253a37f68cd979538db3))
* **custody:** add credential rotation and rollback ([#1691](https://github.com/solana-foundation/solana-developer-platform/pull/1691)) ([14c5ebb](https://github.com/solana-foundation/solana-developer-platform/commit/14c5ebbac6413855313b625451df4fbd6aed666a))
* **earn:** PRO-1867 diff provider APY/TVL against the stored shelf and emit anomaly events ([#1758](https://github.com/solana-foundation/solana-developer-platform/pull/1758)) ([aa5a124](https://github.com/solana-foundation/solana-developer-platform/commit/aa5a124ab8c7d15f0e601ade45d46e15794d7ed2))
* **payments:** one sponsored transaction per payment request per blockhash window ([#1744](https://github.com/solana-foundation/solana-developer-platform/pull/1744)) ([ae19d08](https://github.com/solana-foundation/solana-developer-platform/commit/ae19d08e04ccf399d4c7846c9e4caff29a8e12d4))
* **issuance:** enforce wallet-operation policy on seize, force-burn, and burn ([#1752](https://github.com/solana-foundation/solana-developer-platform/pull/1752)) ([87058a8](https://github.com/solana-foundation/solana-developer-platform/commit/87058a8b2b0cf1332cb18cf40706b7f8f8df73b6))
* **earn:** PRO-1873 address-free positions summary via includeOwnerAddresses=false ([#1738](https://github.com/solana-foundation/solana-developer-platform/pull/1738)) ([613aa62](https://github.com/solana-foundation/solana-developer-platform/commit/613aa626d30465c3cd057fc798f46ed56a9e9c84))
* **issuance:** use exact SDP wallet IDs for execution ([#1653](https://github.com/solana-foundation/solana-developer-platform/pull/1653)) ([6ea2831](https://github.com/solana-foundation/solana-developer-platform/commit/6ea283196a789d2407bf238295fecfae00fb642b))
* **markets:** revamp the DvP create wizard and back amount math with kit fixed-points ([#1743](https://github.com/solana-foundation/solana-developer-platform/pull/1743)) ([b3eaf4f](https://github.com/solana-foundation/solana-developer-platform/commit/b3eaf4f986fa1122ed33d4023d63a00dad9d29f9))
* **earn:** reject unavailable wallets before vault policy ([#1724](https://github.com/solana-foundation/solana-developer-platform/pull/1724)) ([8fcddd9](https://github.com/solana-foundation/solana-developer-platform/commit/8fcddd99ebb594a644fe734db06fca10e767a39f))
* **earn:** add Embedded Yield bank example ([#1741](https://github.com/solana-foundation/solana-developer-platform/pull/1741)) ([92368ce](https://github.com/solana-foundation/solana-developer-platform/commit/92368ce5940186accff1b0d2882838cd67057b95))
* **wallets:** use exact custody wallets for signer checks ([#1732](https://github.com/solana-foundation/solana-developer-platform/pull/1732)) ([b4d693d](https://github.com/solana-foundation/solana-developer-platform/commit/b4d693d5b3b1911e6c0e266fd580ed05fb5abff8))
* **helius-rings:** spend USDC on the default and custom ring rails ([#1733](https://github.com/solana-foundation/solana-developer-platform/pull/1733)) ([908770e](https://github.com/solana-foundation/solana-developer-platform/commit/908770e876df00991fff018c10c1f7a5e7147187))
* **earn:** PRO-1864 detect orphaned split swaps ([#1727](https://github.com/solana-foundation/solana-developer-platform/pull/1727)) ([8bf8de5](https://github.com/solana-foundation/solana-developer-platform/commit/8bf8de537adca763c5bf388e5183e9f2d83be6a4))
* **helius-rings:** move shielded SOL between a custom ring and the default ring ([#1729](https://github.com/solana-foundation/solana-developer-platform/pull/1729)) ([1fddc48](https://github.com/solana-foundation/solana-developer-platform/commit/1fddc48de9d02bb28080ca797c765819c128c62f))
* **dvp:** per-side party ownership reshape — derived roles, party slots, unified funding ([#1722](https://github.com/solana-foundation/solana-developer-platform/pull/1722)) ([dc5080c](https://github.com/solana-foundation/solana-developer-platform/commit/dc5080cdde4238fd6297029463150e01ec463b1c))
* **helius-rings:** enable default-ring note merge ([#1726](https://github.com/solana-foundation/solana-developer-platform/pull/1726)) ([2077e8d](https://github.com/solana-foundation/solana-developer-platform/commit/2077e8d2e97891efb3e1dfcbe54a59f0686db8ca))
* **earn:** PRO-1863 emit reconciliation sweep tick events and fail loudly ([#1717](https://github.com/solana-foundation/solana-developer-platform/pull/1717)) ([349f171](https://github.com/solana-foundation/solana-developer-platform/commit/349f171c52b749e8d42c7f58e0f8c7a52622face))
* **issuance:** warn when an extension rules an asset out of DvP settlement ([#1624](https://github.com/solana-foundation/solana-developer-platform/pull/1624)) ([30f1911](https://github.com/solana-foundation/solana-developer-platform/commit/30f191144f0aa08e915d5e05985c1aad55ba3deb))
* **helius-rings:** persist shared project configuration ([#1701](https://github.com/solana-foundation/solana-developer-platform/pull/1701)) ([a94390c](https://github.com/solana-foundation/solana-developer-platform/commit/a94390cc6ea71d99e95412ca24281bf2ed038892))
* **projects:** metadata-based production project enablement ([#1707](https://github.com/solana-foundation/solana-developer-platform/pull/1707)) ([891951c](https://github.com/solana-foundation/solana-developer-platform/commit/891951cb2cd2ff95f2baae6f7ad4ac1e53c72c6d))
* **dvp:** delivery-versus-payment ([#1684](https://github.com/solana-foundation/solana-developer-platform/pull/1684)) ([485c8df](https://github.com/solana-foundation/solana-developer-platform/commit/485c8dfe0367a589beddfbbe4d1aab35a38dfa2e))
* **issuance:** simplify draft creation and remove retired workflow UI ([#1706](https://github.com/solana-foundation/solana-developer-platform/pull/1706)) ([0127594](https://github.com/solana-foundation/solana-developer-platform/commit/0127594e00e82de508629c37d6ecef0ff7d64202))
* **earn:** PRO-1866 record earn money actions in the audit ledger ([#1714](https://github.com/solana-foundation/solana-developer-platform/pull/1714)) ([953d562](https://github.com/solana-foundation/solana-developer-platform/commit/953d562211342d8674dd832327893ad9daa9556f))
* **web:** add icons to the Markets subnav items ([#1663](https://github.com/solana-foundation/solana-developer-platform/pull/1663)) ([deb3546](https://github.com/solana-foundation/solana-developer-platform/commit/deb35460e6a2119faca9a54d8301ed90f58eb60a))
* **helius-rings:** Upgrade Helius Rings to zolana 0.1.6-alpha, and make an identity mismatch recoverable ([#1680](https://github.com/solana-foundation/solana-developer-platform/pull/1680)) ([84caa06](https://github.com/solana-foundation/solana-developer-platform/commit/84caa068a2dcbdc95094aa53c2ce0789e5e9148c))
* **smoke:** stage smoke signs in via Clerk ticket flow on the canary identity ([#1676](https://github.com/solana-foundation/solana-developer-platform/pull/1676)) ([220298c](https://github.com/solana-foundation/solana-developer-platform/commit/220298c28a0ecda7f47a7a8af73702fb6f65e9c4))
* **smoke:** fail the gate loudly when STAGE_SMOKE_READY is unset ([#1685](https://github.com/solana-foundation/solana-developer-platform/pull/1685)) ([112f7b8](https://github.com/solana-foundation/solana-developer-platform/commit/112f7b8401e66f91e1251bd9d30b323afcad2743))

### Bug Fixes

* **payments:** refuse a signature written against superseded unsigned bytes ([#1760](https://github.com/solana-foundation/solana-developer-platform/pull/1760)) ([9c2550f](https://github.com/solana-foundation/solana-developer-platform/commit/9c2550fba971f5ab11e2abbe47c4ac45800ebaa9))
* **earn:** compare anomaly bounds exactly ([#1761](https://github.com/solana-foundation/solana-developer-platform/pull/1761)) ([8e4d36f](https://github.com/solana-foundation/solana-developer-platform/commit/8e4d36f2088ed20f006381e1065035e9cb8b53a1))
* **web:** polish issuance editing and wallet empty states ([#1759](https://github.com/solana-foundation/solana-developer-platform/pull/1759)) ([19704bf](https://github.com/solana-foundation/solana-developer-platform/commit/19704bfb3396ac632602064cf6947525260804d3))
* **earn:** remove embedded yield wallet request fanout ([#1751](https://github.com/solana-foundation/solana-developer-platform/pull/1751)) ([d945b78](https://github.com/solana-foundation/solana-developer-platform/commit/d945b7840be19784b32531ae0c96f2fbe2ffd42e))
* **custody:** persist and reconcile credential secrets ([#1687](https://github.com/solana-foundation/solana-developer-platform/pull/1687)) ([7bab063](https://github.com/solana-foundation/solana-developer-platform/commit/7bab06355aa79e5fd6663fa8303a4ecbf00f3c73))
* **smoke:** only read earn strategies when the smoke posture enables earn ([#1756](https://github.com/solana-foundation/solana-developer-platform/pull/1756)) ([470a026](https://github.com/solana-foundation/solana-developer-platform/commit/470a026e5c268e61f56d338d458026b30c61d06f))
* **smoke:** run the stage smoke against the deployed stage dashboard ([#1753](https://github.com/solana-foundation/solana-developer-platform/pull/1753)) ([45ced0d](https://github.com/solana-foundation/solana-developer-platform/commit/45ced0d89334933c8c0d919abf37fff062eef9c7))
* **earn:** PRO-1904 submitted-movement expiry corroboration, PRO-1872 public OpenAPI gate, PRO-1871 sponsor key guidance ([#1747](https://github.com/solana-foundation/solana-developer-platform/pull/1747)) ([5c6b6f8](https://github.com/solana-foundation/solana-developer-platform/commit/5c6b6f8aec731de0dbce96611ffd24e987a7ac1d))
* **issuance:** bind allowlist signing to the API key's wallet scope ([#1713](https://github.com/solana-foundation/solana-developer-platform/pull/1713)) ([e24b8ae](https://github.com/solana-foundation/solana-developer-platform/commit/e24b8ae93eddae6bdb6fc574d5b7e8e27b53baa7))
* **private-channels:** map a gateway 403 on the balance probe to a zero balance ([#1184](https://github.com/solana-foundation/solana-developer-platform/pull/1184)) ([b6b5f65](https://github.com/solana-foundation/solana-developer-platform/commit/b6b5f65db74b6b1cee751cbccc152ddcefda6724))
* **issuance:** clarify action confirmations and wallet validation ([#1736](https://github.com/solana-foundation/solana-developer-platform/pull/1736)) ([c7b77c9](https://github.com/solana-foundation/solana-developer-platform/commit/c7b77c900e572421b63eded1612f245a897fd590))
* **ci:** unblock the stage smoke and Docs Integrity ([#1735](https://github.com/solana-foundation/solana-developer-platform/pull/1735)) ([c74b2f9](https://github.com/solana-foundation/solana-developer-platform/commit/c74b2f9816d7693efbefbf99e9859af22e235ffe))
* **smoke:** wait long enough for Clerk to activate the organization ([#1731](https://github.com/solana-foundation/solana-developer-platform/pull/1731)) ([02d7e4b](https://github.com/solana-foundation/solana-developer-platform/commit/02d7e4bdee4550758f20e9336b6d6a40262b3851))
* **earn:** read vault fee copy from the strategy and position, not the quote ([#1734](https://github.com/solana-foundation/solana-developer-platform/pull/1734)) ([323552f](https://github.com/solana-foundation/solana-developer-platform/commit/323552f5f71d930a103eeeae07d014716a5ad1e4))
* **earn:** make the project a boundary on earn programs ([#1715](https://github.com/solana-foundation/solana-developer-platform/pull/1715)) ([de2241f](https://github.com/solana-foundation/solana-developer-platform/commit/de2241f4a8084669ec5f9e4545f132b1b3473beb))
* **wallets:** route the signer check through the guarded RPC egress ([#1709](https://github.com/solana-foundation/solana-developer-platform/pull/1709)) ([415ea6c](https://github.com/solana-foundation/solana-developer-platform/commit/415ea6c84c33964de0df01cef0974906694d3aef))
* **api:** bound webhook request bodies and per-address request rate ([#1712](https://github.com/solana-foundation/solana-developer-platform/pull/1712)) ([2b7cacf](https://github.com/solana-foundation/solana-developer-platform/commit/2b7cacf62c53f852dee88d2fa46368c9474c3c7f))
* **custody:** HOO-1005 Deepsec: harden provider credentials and redirects ([#1443](https://github.com/solana-foundation/solana-developer-platform/pull/1443)) ([ad1942c](https://github.com/solana-foundation/solana-developer-platform/commit/ad1942c737fb1f9f8da622a659301affffa8cb3e))
* **smoke:** activate the ticket session and org together ([#1721](https://github.com/solana-foundation/solana-developer-platform/pull/1721)) ([da01ed1](https://github.com/solana-foundation/solana-developer-platform/commit/da01ed1f9953a512d4f42f2f484f77a06ba43b0e))
* **api:** scope customer-link reference uniqueness to bvnk and lightspark ([#1665](https://github.com/solana-foundation/solana-developer-platform/pull/1665)) ([c7086c4](https://github.com/solana-foundation/solana-developer-platform/commit/c7086c434ad4c012e81207b711cc44103d793b3d))
* **api, web:** PRO-1865 harden the earn browser boundary ([#1704](https://github.com/solana-foundation/solana-developer-platform/pull/1704)) ([31eece2](https://github.com/solana-foundation/solana-developer-platform/commit/31eece29d361500eae7c27f062892914e6d797f0))
* **issuance:** HOO-1013 harden pause state, deploy claims, metadata origins, and provider actions ([#1664](https://github.com/solana-foundation/solana-developer-platform/pull/1664)) ([c5705de](https://github.com/solana-foundation/solana-developer-platform/commit/c5705debfcfb76d4b689b1af71bf44131cae670f))
* **smoke:** consume the ticket via URL in the untraced context ([#1700](https://github.com/solana-foundation/solana-developer-platform/pull/1700)) ([1e3895e](https://github.com/solana-foundation/solana-developer-platform/commit/1e3895ee1fc487caaefe09d1b9cb9d0f6c0b0880))
* **custody:** enforce provider entitlement at runtime ([#1686](https://github.com/solana-foundation/solana-developer-platform/pull/1686)) ([8d5828a](https://github.com/solana-foundation/solana-developer-platform/commit/8d5828a1adb4027cd65c88f4a5537408f693f389))
* **ci:** re-arm release auto-merge from the armed headline, not from an enable error ([#1667](https://github.com/solana-foundation/solana-developer-platform/pull/1667)) ([41ce36c](https://github.com/solana-foundation/solana-developer-platform/commit/41ce36c7adafaed68611799b3b9885da7b29f45a))
* **earn:** enforce exit slippage floor (PRO-1861) + cross-tenant/authz test evidence (PRO-1860) ([#1703](https://github.com/solana-foundation/solana-developer-platform/pull/1703)) ([f133f3d](https://github.com/solana-foundation/solana-developer-platform/commit/f133f3da531170a066a23295483514b819556e63))
* **private-channels:** make instance deletion safe with a durable draining state ([#1672](https://github.com/solana-foundation/solana-developer-platform/pull/1672)) ([92f130f](https://github.com/solana-foundation/solana-developer-platform/commit/92f130f09189d6927b4cb1b1ab6934acfdd7b274))
* **web:** use the canonical dashboard header on Markets pages ([#1702](https://github.com/solana-foundation/solana-developer-platform/pull/1702)) ([3ce2ec9](https://github.com/solana-foundation/solana-developer-platform/commit/3ce2ec9d5a9cb3b11e7bc5f851963894bf4be9c0))
* **smoke:** assert ticket sign-in completes; activate session and org together ([#1697](https://github.com/solana-foundation/solana-developer-platform/pull/1697)) ([d3fe914](https://github.com/solana-foundation/solana-developer-platform/commit/d3fe914dfbca0f903f22cdd426e3c130152bec7b))
* **earn:** HOO-1559 authorize and govern Earn program withdrawals ([#1681](https://github.com/solana-foundation/solana-developer-platform/pull/1681)) ([18f82d0](https://github.com/solana-foundation/solana-developer-platform/commit/18f82d0594221ba889faaa329e21e6610b0cf1d7))
* **compliance:** make Chainalysis and Elliptic decisions unambiguous ([#1673](https://github.com/solana-foundation/solana-developer-platform/pull/1673)) ([3c83df2](https://github.com/solana-foundation/solana-developer-platform/commit/3c83df25c849d33872e185fdfd7e326146671f48))
* HOO-1014 dashboard value moving actions ([#1451](https://github.com/solana-foundation/solana-developer-platform/pull/1451)) ([510e29e](https://github.com/solana-foundation/solana-developer-platform/commit/510e29ee303a10484356d69ae03c1fa83d16ed8e))
* **ci:** pass turbo --cache-dir so the runner cache actually persists ([#1689](https://github.com/solana-foundation/solana-developer-platform/pull/1689)) ([a3a5023](https://github.com/solana-foundation/solana-developer-platform/commit/a3a50230e3772b37b4a604b0d72f413eb1efe37c))

### Documentation

* **earn:** state how the audit actor is sourced per direction ([#1739](https://github.com/solana-foundation/solana-developer-platform/pull/1739)) ([c5599b0](https://github.com/solana-foundation/solana-developer-platform/commit/c5599b0e452b11cc44a8cc7ce2bdf9f8d06b3367))

### Refactors

* **payments:** derive ramp terminal and cancelable statuses from shared records ([#1646](https://github.com/solana-foundation/solana-developer-platform/pull/1646)) ([1fb0c37](https://github.com/solana-foundation/solana-developer-platform/commit/1fb0c37d227da3180101d25d1517bf616ba7348f))
* **dvp:** reuse kit helpers and brand solana domain types ([#1720](https://github.com/solana-foundation/solana-developer-platform/pull/1720)) ([b30157d](https://github.com/solana-foundation/solana-developer-platform/commit/b30157d56dcbb013189f9a809c1b2e2b4900c41e))
* **ramps:** quote and requirements take assetRail ([#1607](https://github.com/solana-foundation/solana-developer-platform/pull/1607)) ([c2bc8a4](https://github.com/solana-foundation/solana-developer-platform/commit/c2bc8a46e2b7b10585e3f117285e89f1de08574f))

### Maintenance

* **web:** build the stage dashboard from main ([#1762](https://github.com/solana-foundation/solana-developer-platform/pull/1762)) ([3cd7a1b](https://github.com/solana-foundation/solana-developer-platform/commit/3cd7a1bf406436b392804feff294c0185473e7da))
* **workflows:** 8 API shards, parallel issuance E2E, path-scoped docker/e2e, compose layer cache ([#1742](https://github.com/solana-foundation/solana-developer-platform/pull/1742)) ([97f333e](https://github.com/solana-foundation/solana-developer-platform/commit/97f333e8a5ad4224a80d2f58a94199e7383dc878))
* **web:** MoneyGram widget receives no phone or address prefill ([#1725](https://github.com/solana-foundation/solana-developer-platform/pull/1725)) ([59538f4](https://github.com/solana-foundation/solana-developer-platform/commit/59538f4616c88d24f3585bd4465942d54aba0e9c))
* **api:** shard the unit-test job 4 ways with a merged coverage gate ([#1730](https://github.com/solana-foundation/solana-developer-platform/pull/1730)) ([a26d5c1](https://github.com/solana-foundation/solana-developer-platform/commit/a26d5c173e2ae19780e721688555480210a6da61))
* **earn:** enforce immutable SDK dependencies ([#1716](https://github.com/solana-foundation/solana-developer-platform/pull/1716)) ([c470007](https://github.com/solana-foundation/solana-developer-platform/commit/c470007ba4e48de440d0f300ec2ab043b0f83f55))
* **earn:** PRO-1862 close the remaining admission and exit regression cells ([#1710](https://github.com/solana-foundation/solana-developer-platform/pull/1710)) ([d66bc2f](https://github.com/solana-foundation/solana-developer-platform/commit/d66bc2ff1eaeaa1ca494c713c7cc58c7814864a8))
* **web:** make asset-profile deploy-date assertion timezone-independent ([#1705](https://github.com/solana-foundation/solana-developer-platform/pull/1705)) ([0a97ae0](https://github.com/solana-foundation/solana-developer-platform/commit/0a97ae0cfcc2cc6e92c662a557a7e37e7d705d89))
* unit tests on hosted runners with a GitHub-cached turbo store ([#1696](https://github.com/solana-foundation/solana-developer-platform/pull/1696)) ([1d459be](https://github.com/solana-foundation/solana-developer-platform/commit/1d459be77005b894dcbca48b9394b51f3d600410))
* drop vestigial postgres/redis service containers from the unit-test jobs ([#1690](https://github.com/solana-foundation/solana-developer-platform/pull/1690)) ([65e77f6](https://github.com/solana-foundation/solana-developer-platform/commit/65e77f6e268ffb47dfe6727432edf7685d04593d))
* **ci:** correct checkout sha annotations to v7.0.1 ([#1674](https://github.com/solana-foundation/solana-developer-platform/pull/1674)) ([3142f24](https://github.com/solana-foundation/solana-developer-platform/commit/3142f24232e2f30c2c8d7ca98c29fff9c709e622))
* packages leg on hosted runners; superseded PR runs auto-cancel ([#1693](https://github.com/solana-foundation/solana-developer-platform/pull/1693)) ([7b854bd](https://github.com/solana-foundation/solana-developer-platform/commit/7b854bddd8ba01a33d3130e18bba841f4fda08ae))

## [0.74.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.73.0...v0.74.0) (2026-09-08)

### Features

* HOO-997 enforce PII scrubbing across Sentry, logs, and audit metadata ([#1406](https://github.com/solana-foundation/solana-developer-platform/pull/1406)) ([007ae68](https://github.com/solana-foundation/solana-developer-platform/commit/007ae68492038ec7e8fca07ec414419225d56c94))
* **earn:** reconcile custody vault shares against recorded positions ([#1662](https://github.com/solana-foundation/solana-developer-platform/pull/1662)) ([77b2c48](https://github.com/solana-foundation/solana-developer-platform/commit/77b2c488a065f48245b7ea16e2c2630766c896c8))
* **earn:** Jupiter Lend USDT ([#1657](https://github.com/solana-foundation/solana-developer-platform/pull/1657)) ([d23445a](https://github.com/solana-foundation/solana-developer-platform/commit/d23445a8c60d8e85a4c350ec6dd670e6d14b561e))
* **api:** HOO-1000 enforce tenant isolation at the database with RLS identities ([#1447](https://github.com/solana-foundation/solana-developer-platform/pull/1447)) ([aecc1b0](https://github.com/solana-foundation/solana-developer-platform/commit/aecc1b053eb38b7fa8640a33c83903a6d7fde1b2))

### Bug Fixes

* make egress-allowlist refusals visible to operators ([#1659](https://github.com/solana-foundation/solana-developer-platform/pull/1659)) ([e1d9734](https://github.com/solana-foundation/solana-developer-platform/commit/e1d9734350234ea38294b8a8add2d319a0814e7d))
* **api, web:** HOO-1017 DeepSec: authorize and deduplicate private-channel value movement ([#1542](https://github.com/solana-foundation/solana-developer-platform/pull/1542)) ([6f0c3e0](https://github.com/solana-foundation/solana-developer-platform/commit/6f0c3e04e55f6f07c69ade0485a79bef0e4aa310))
* **api:** HOO-1003 route every private-channel probe through the egress guard ([#1543](https://github.com/solana-foundation/solana-developer-platform/pull/1543)) ([77d8bdb](https://github.com/solana-foundation/solana-developer-platform/commit/77d8bdbb2a7377a0f068972f96c5fce656d2990e))
* **api:** stamp database identity on the Clerk onboarding middleware ([#1661](https://github.com/solana-foundation/solana-developer-platform/pull/1661)) ([52e5c9a](https://github.com/solana-foundation/solana-developer-platform/commit/52e5c9ac7ba709f489534d74a46b05f439c139c7))
* **earn:** improve wallet empty states and balance refresh ([#1655](https://github.com/solana-foundation/solana-developer-platform/pull/1655)) ([bfc9e16](https://github.com/solana-foundation/solana-developer-platform/commit/bfc9e160534871c66293da5f7b26ac9f02d27791))

### Maintenance

* unbreak the Doppler login and the Surfpool duplicate-submit path ([#1682](https://github.com/solana-foundation/solana-developer-platform/pull/1682)) ([5ed3de0](https://github.com/solana-foundation/solana-developer-platform/commit/5ed3de01725001435215f7ec502a046e2f5b59b1))
* unit tests on the self-hosted dev-VM runner, packages split out ([#1575](https://github.com/solana-foundation/solana-developer-platform/pull/1575)) ([9df9838](https://github.com/solana-foundation/solana-developer-platform/commit/9df98389c8b55f6d3297dac8c56c1d0e62516c9f))
* **deps:** bump the solana group across 1 directory with 7 updates ([#1651](https://github.com/solana-foundation/solana-developer-platform/pull/1651)) ([6ba2d7a](https://github.com/solana-foundation/solana-developer-platform/commit/6ba2d7a59ef3594e06d75a5e17b0322289f38431))
* **deps:** bump the minor-patch group across 1 directory with 43 updates ([#1641](https://github.com/solana-foundation/solana-developer-platform/pull/1641)) ([f7e0c64](https://github.com/solana-foundation/solana-developer-platform/commit/f7e0c64960e6c63478417c7cea9696ae099df88f))

## [0.73.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.72.0...v0.73.0) (2026-09-04)

### Features

* **web:** gate unfinished dashboard modules for Earn onboarding ([#1642](https://github.com/solana-foundation/solana-developer-platform/pull/1642)) ([2a477f1](https://github.com/solana-foundation/solana-developer-platform/commit/2a477f11def66b1bf32f4231396f776d86c6cba9))
* **ci:** ephemeral per-PR API environments on dev (PRO-1767) ([#1520](https://github.com/solana-foundation/solana-developer-platform/pull/1520)) ([15f49df](https://github.com/solana-foundation/solana-developer-platform/commit/15f49df10e865bf5330546123cb2d312e02dc78c))
* **helius:** named custom rings with ring-bound withdraws and private transfers ([#1523](https://github.com/solana-foundation/solana-developer-platform/pull/1523)) ([8ed29e6](https://github.com/solana-foundation/solana-developer-platform/commit/8ed29e6dc0aaf563b74014c7d1b1f5adf5dbd9d9))

### Bug Fixes

* HOO-1008 Deepsec: make API-key revocation and secret handoff immediate ([#1214](https://github.com/solana-foundation/solana-developer-platform/pull/1214)) ([76dd460](https://github.com/solana-foundation/solana-developer-platform/commit/76dd4602daf4460eaeaa3e9c05f991b670ae93f7))
* **payments:** refetch counterparty requirements on every provider selection ([#1649](https://github.com/solana-foundation/solana-developer-platform/pull/1649)) ([aaee61d](https://github.com/solana-foundation/solana-developer-platform/commit/aaee61d6eab125a2a0d0d3562816d39c3a746315))

## [0.72.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.71.0...v0.72.0) (2026-09-04)

### Features

* **custody:** expose connection inventory runtime state ([#1582](https://github.com/solana-foundation/solana-developer-platform/pull/1582)) ([6efd7a5](https://github.com/solana-foundation/solana-developer-platform/commit/6efd7a504fc6e683b2fa1ea0fa0355fb8e294067))
* **payments:** explicit saved payout-account picker on the offramp wizard ([#1639](https://github.com/solana-foundation/solana-developer-platform/pull/1639)) ([749ba00](https://github.com/solana-foundation/solana-developer-platform/commit/749ba00c3ce249d58edd1c0b24de11007dea2c8e))
* **earn:** simplify Embedded Yield integration ([#1643](https://github.com/solana-foundation/solana-developer-platform/pull/1643)) ([d407ca0](https://github.com/solana-foundation/solana-developer-platform/commit/d407ca0ac66e1c4db3f9366ab2c74a3263155e8c))
* **payments:** surface provider customers on counterparty detail ([#1636](https://github.com/solana-foundation/solana-developer-platform/pull/1636)) ([6bc830e](https://github.com/solana-foundation/solana-developer-platform/commit/6bc830e46d9bd32292f2a06b79e621ae55c5fb55))
* **payments:** corridor-aware lightspark offramp requirements with payout-account auto-reuse ([#1633](https://github.com/solana-foundation/solana-developer-platform/pull/1633)) ([beee453](https://github.com/solana-foundation/solana-developer-platform/commit/beee4536de1317b6a18e7ed69dd36ae4bfbb7c50))
* **earn:** partner fee payer, unified owner addressing, poll read-through, public catalogue ([#1613](https://github.com/solana-foundation/solana-developer-platform/pull/1613)) ([c4e07c8](https://github.com/solana-foundation/solana-developer-platform/commit/c4e07c831bd742b6e04c032f855af1d3adbbb589))
* **earn:** harden embedded yield integration ([#1615](https://github.com/solana-foundation/solana-developer-platform/pull/1615)) ([aad08a5](https://github.com/solana-foundation/solana-developer-platform/commit/aad08a5bb1faaa2f12fd252ca736480cc64db19d))
* **ramps:** BVNK collect_counterparty JIT PII collection + explicit agreement consent ([#1621](https://github.com/solana-foundation/solana-developer-platform/pull/1621)) ([f701840](https://github.com/solana-foundation/solana-developer-platform/commit/f7018402f456545fdf5dc88382b12dd54dc893b4))

### Bug Fixes

* **earn:** harden Embedded Yield devnet flows ([#1638](https://github.com/solana-foundation/solana-developer-platform/pull/1638)) ([e651829](https://github.com/solana-foundation/solana-developer-platform/commit/e6518291044a00c53720179188d914440e70f80b))
* **web:** surface the real Private Channels setup failure instead of a fixed string ([#1634](https://github.com/solana-foundation/solana-developer-platform/pull/1634)) ([a61803b](https://github.com/solana-foundation/solana-developer-platform/commit/a61803bdc14227fe7cb04bfbf1bd505fe01843c7))
* **earn:** pre-fund Veda AllowedUser rent so sponsored first deposits pass ([#1614](https://github.com/solana-foundation/solana-developer-platform/pull/1614)) ([dd685e8](https://github.com/solana-foundation/solana-developer-platform/commit/dd685e8cbc784f99c5ae09b08606d72d013a029d))

### Maintenance

* **smoke:** stage-only smoke workflow on api-preview.solana.com ([#1648](https://github.com/solana-foundation/solana-developer-platform/pull/1648)) ([e822269](https://github.com/solana-foundation/solana-developer-platform/commit/e822269a9b7d0aefdb03ee48a79eea103c9c1e13))
* route all code ownership through the foundation product team ([#1630](https://github.com/solana-foundation/solana-developer-platform/pull/1630)) ([1c1e05b](https://github.com/solana-foundation/solana-developer-platform/commit/1c1e05be7923fe67dba55ae546150f19a94dc38d))
* **deps:** bump the fast-uri pnpm override to 3.1.7 ([#1640](https://github.com/solana-foundation/solana-developer-platform/pull/1640)) ([8c56fa1](https://github.com/solana-foundation/solana-developer-platform/commit/8c56fa1f83b3e926c130045cb72f71c9c2db9851))

## [0.71.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.70.0...v0.71.0) (2026-09-03)

### Features

* **payments:** BVNK client on v2 surfaces — customers, agreements, ledger wallets ([#1620](https://github.com/solana-foundation/solana-developer-platform/pull/1620)) ([307bc89](https://github.com/solana-foundation/solana-developer-platform/commit/307bc898dc374c3c2f9671f82052eda20fcb98df))
* **api:** BVNK state on counterparty_provider_accounts — kind column, drop provider_data.bvnk ([#1619](https://github.com/solana-foundation/solana-developer-platform/pull/1619)) ([9421fb0](https://github.com/solana-foundation/solana-developer-platform/commit/9421fb0d2ece0b50134f95786e8724132e474cbb))
* **deploy:** stage replaces dev in the merge pipeline; dev deploys by PR label ([#1622](https://github.com/solana-foundation/solana-developer-platform/pull/1622)) ([7d4cfec](https://github.com/solana-foundation/solana-developer-platform/commit/7d4cfecae9a071128f3afd1f6b24a5fc200bf93a))
* **rpc:** fail over across configured providers on transient errors ([#1603](https://github.com/solana-foundation/solana-developer-platform/pull/1603)) ([7e6c015](https://github.com/solana-foundation/solana-developer-platform/commit/7e6c015113edd818a785f6eb5948e9c504341eae))
* **web:** show provider accounts on the counterparty detail page ([#1591](https://github.com/solana-foundation/solana-developer-platform/pull/1591)) ([6d22c30](https://github.com/solana-foundation/solana-developer-platform/commit/6d22c3069436dc8e9de83a202b1dbc95d91927ad))
* **earn:** polish Markets yield UX ([#1583](https://github.com/solana-foundation/solana-developer-platform/pull/1583)) ([4669722](https://github.com/solana-foundation/solana-developer-platform/commit/4669722a886e2b7e76553f27b5e08866ab1a225a))
* **private-channels:** simplify channel management ([#1608](https://github.com/solana-foundation/solana-developer-platform/pull/1608)) ([e83004e](https://github.com/solana-foundation/solana-developer-platform/commit/e83004e37e8ce94f193b312cc9a9f9b8459a319d))
* **web:** offramp wizard — reuse an existing corridor account or add another ([#1590](https://github.com/solana-foundation/solana-developer-platform/pull/1590)) ([ed2c5aa](https://github.com/solana-foundation/solana-developer-platform/commit/ed2c5aa06dca100d040f13edad29ef513b695471))
* **api:** drop Sentry from the API — error tracking stays web-only ([#1602](https://github.com/solana-foundation/solana-developer-platform/pull/1602)) ([cdadebc](https://github.com/solana-foundation/solana-developer-platform/commit/cdadebc7ac730efe0c6c2d58113e08865a6bae6e))
* **api:** offramp quote accepts explicit provider-account selection ([#1589](https://github.com/solana-foundation/solana-developer-platform/pull/1589)) ([3bb6821](https://github.com/solana-foundation/solana-developer-platform/commit/3bb6821682b407e080134fcd06aafc331bf880f3))
* **web:** guard ramp providers behind per-provider feature flags ([#1599](https://github.com/solana-foundation/solana-developer-platform/pull/1599)) ([4d9a056](https://github.com/solana-foundation/solana-developer-platform/commit/4d9a05684d3c715e5d1f046a6735229a174d3d2a))
* **payments:** pin recurring payments to exact SDP wallets ([#1560](https://github.com/solana-foundation/solana-developer-platform/pull/1560)) ([04038fb](https://github.com/solana-foundation/solana-developer-platform/commit/04038fbfe15d5247d6a5345c56f5da5397364447))
* **deploy:** shadow stage deploy on every merge to main ([#1601](https://github.com/solana-foundation/solana-developer-platform/pull/1601)) ([cfa8760](https://github.com/solana-foundation/solana-developer-platform/commit/cfa8760e2abae5664861a5488cfe9100ec5c9080))
* **ramps:** payout tree surfaces account id, rail, and display info ([#1588](https://github.com/solana-foundation/solana-developer-platform/pull/1588)) ([b81e5b3](https://github.com/solana-foundation/solana-developer-platform/commit/b81e5b3bd26f01a44cde9a2b895d6e3206e1849a))
* **api:** list counterparty provider accounts with JIT Grid enrichment ([#1587](https://github.com/solana-foundation/solana-developer-platform/pull/1587)) ([f48734f](https://github.com/solana-foundation/solana-developer-platform/commit/f48734f453492eff6078f23ce0f3085d567fa43c))
* **api:** multi-account corridors — payment_rail column, drop one-active-per-corridor uniqueness ([#1586](https://github.com/solana-foundation/solana-developer-platform/pull/1586)) ([f4cee88](https://github.com/solana-foundation/solana-developer-platform/commit/f4cee88c8ceb78eab815a32f5a0cf0847bf6285c))
* **ramps:** country requirement-field kind — codes-only wire format ([#1585](https://github.com/solana-foundation/solana-developer-platform/pull/1585)) ([5bfab5f](https://github.com/solana-foundation/solana-developer-platform/commit/5bfab5f8b20033c04bccefad701db20879beddc7))

### Bug Fixes

* **issuance:** stop pre-selecting scaledUiAmount on tokenized securities ([#1606](https://github.com/solana-foundation/solana-developer-platform/pull/1606)) ([a215f0d](https://github.com/solana-foundation/solana-developer-platform/commit/a215f0d26a6ed4e7d2efe07302fbbcb1739f00e8))
* **test:** boundary-immune rate-limit count reads ([#1616](https://github.com/solana-foundation/solana-developer-platform/pull/1616)) ([f5a66ac](https://github.com/solana-foundation/solana-developer-platform/commit/f5a66acf9c7e3279e33ffba188d593be0736c2fa))
* **earn:** sponsor Veda ATA rent, refine sim errors, honest fee copy ([#1611](https://github.com/solana-foundation/solana-developer-platform/pull/1611)) ([6374382](https://github.com/solana-foundation/solana-developer-platform/commit/6374382d394a862ba091a11c9de60f14e5240ffd))
* make the i18n audit and ramp-support tooling usable on Windows ([#1569](https://github.com/solana-foundation/solana-developer-platform/pull/1569)) ([c1ac30a](https://github.com/solana-foundation/solana-developer-platform/commit/c1ac30a8a85325bf640bde8788845c6111298f15))
* **web:** rework the integrations page actions and status filters ([#1545](https://github.com/solana-foundation/solana-developer-platform/pull/1545)) ([de1c65f](https://github.com/solana-foundation/solana-developer-platform/commit/de1c65fc2360a213fae4677131f3d1ba3f3ffdb8))
* **ramps:** re-pin MoneyGram SDK to upstream c3ae7247 ([#1598](https://github.com/solana-foundation/solana-developer-platform/pull/1598)) ([c18406b](https://github.com/solana-foundation/solana-developer-platform/commit/c18406b740ca51304aa5b52032b522b2771c66e1))
* **docs:** serve partner logos and raw img assets under /docs ([#1584](https://github.com/solana-foundation/solana-developer-platform/pull/1584)) ([18c87af](https://github.com/solana-foundation/solana-developer-platform/commit/18c87afe455a64597a08d75466f3826bacbc57fb))
* **ci:** rollback verify falls back to the signing origin at the pinned digest ([#1597](https://github.com/solana-foundation/solana-developer-platform/pull/1597)) ([dd5bab9](https://github.com/solana-foundation/solana-developer-platform/commit/dd5bab94f523cb14ae580348a159ae767545ebc6))
* **ci:** candidate digest check accepts the signed OCI index's own manifests ([#1594](https://github.com/solana-foundation/solana-developer-platform/pull/1594)) ([50b1bf1](https://github.com/solana-foundation/solana-developer-platform/commit/50b1bf17dac287e2b67b2f22139856969dd2e974))

### Documentation

* **skills:** refresh ramp skills for the requirements event model ([#1628](https://github.com/solana-foundation/solana-developer-platform/pull/1628)) ([80be59f](https://github.com/solana-foundation/solana-developer-platform/commit/80be59fe28c144f8c695f32fa502511fe81a9869))
* **earn:** bring the provider playbook up to the vault-direct era ([#1579](https://github.com/solana-foundation/solana-developer-platform/pull/1579)) ([dd9a828](https://github.com/solana-foundation/solana-developer-platform/commit/dd9a828027abfdc54f5e712a1f84fbeb5ff8e87d))

### Maintenance

* **deps:** bump mosaic sdk to v0.2.0 ([#1618](https://github.com/solana-foundation/solana-developer-platform/pull/1618)) ([06e5f34](https://github.com/solana-foundation/solana-developer-platform/commit/06e5f34259409a686d5046e4048284c427f9d906))
* enforceable branch controls — always-run security checks, rules-drift watch ([#1625](https://github.com/solana-foundation/solana-developer-platform/pull/1625)) ([1cfba93](https://github.com/solana-foundation/solana-developer-platform/commit/1cfba93e5030fe5e0e1f3340dca45041c3790c40))
* **smoke:** stage smoke target with readiness heartbeat ([#1617](https://github.com/solana-foundation/solana-developer-platform/pull/1617)) ([3060128](https://github.com/solana-foundation/solana-developer-platform/commit/30601285c4a9d5a66b5970544b1a76ad971fbde8))
* **web:** refresh i18n ui-copy baseline for the flags move ([#1612](https://github.com/solana-foundation/solana-developer-platform/pull/1612)) ([d5e0fb6](https://github.com/solana-foundation/solana-developer-platform/commit/d5e0fb69e91d1f0a6d5c8d1957bc7bcd3fe54330))

## [0.70.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.69.0...v0.70.0) (2026-09-02)

### Features

* **web:** streamline counterparty creation and section ramp requirement forms ([#1580](https://github.com/solana-foundation/solana-developer-platform/pull/1580)) ([c6d27ac](https://github.com/solana-foundation/solana-developer-platform/commit/c6d27ac39987be1599a3cbf9e953544dc7cf849a))
* **earn:** surface Veda and confirm its devnet Test Vault deployment ([#1564](https://github.com/solana-foundation/solana-developer-platform/pull/1564)) ([1d26c81](https://github.com/solana-foundation/solana-developer-platform/commit/1d26c8129c09a3a26c08f18f66d8e5e4b59d437b))
* **earn:** curated V1 Kamino shelf, TVL ranking, liquidity/provider columns ([#1562](https://github.com/solana-foundation/solana-developer-platform/pull/1562)) ([07e7063](https://github.com/solana-foundation/solana-developer-platform/commit/07e706358289874fd21b9d6ac09810051c4d080e))
* **payments:** Lightspark per-corridor payouts and Grid settlement webhooks ([#1577](https://github.com/solana-foundation/solana-developer-platform/pull/1577)) ([8e0597d](https://github.com/solana-foundation/solana-developer-platform/commit/8e0597d191ee170a0a05c1da7156dbe29f4def12))
* **api:** per-call vendor telemetry at every client boundary ([#1530](https://github.com/solana-foundation/solana-developer-platform/pull/1530)) ([d4e6f30](https://github.com/solana-foundation/solana-developer-platform/commit/d4e6f304e43a169e3115ebaddc096aeabd367d78))
* **payments:** add a compile-checked surfacing gate for ramp providers ([#1493](https://github.com/solana-foundation/solana-developer-platform/pull/1493)) ([1f6051e](https://github.com/solana-foundation/solana-developer-platform/commit/1f6051eb6e0ec913d4987f5e3e47393b02c04fb6))
* **web:** polish Embedded Yield portfolio ([#1563](https://github.com/solana-foundation/solana-developer-platform/pull/1563)) ([829d1dd](https://github.com/solana-foundation/solana-developer-platform/commit/829d1dddd8e7dcfeccb17545df7f28ea57711722))
* **earn:** swap-funded deposits — pay in USDC/USDG/PYUSD/USDT, Jupit… ([#1559](https://github.com/solana-foundation/solana-developer-platform/pull/1559)) ([2058445](https://github.com/solana-foundation/solana-developer-platform/commit/20584452156abb36261163784e935daafa3f9b5a))
* **payments:** collect Lightspark purpose-of-payment in counterparty requirements ([#1572](https://github.com/solana-foundation/solana-developer-platform/pull/1572)) ([96c90cd](https://github.com/solana-foundation/solana-developer-platform/commit/96c90cde56d0f118e713194125f7ff75281e8601))
* **payments:** create Lightspark customers from JIT identity collection ([#1570](https://github.com/solana-foundation/solana-developer-platform/pull/1570)) ([25cbe4f](https://github.com/solana-foundation/solana-developer-platform/commit/25cbe4f4de3a6c4bd5dbb13833976fc369a471c3))
* **private-channels:** replace invitations with project identities ([#1558](https://github.com/solana-foundation/solana-developer-platform/pull/1558)) ([989f43f](https://github.com/solana-foundation/solana-developer-platform/commit/989f43f873d6a7015100ef2e4705fe8dc12551bc))
* **ramps:** rework rail discovery into ramp-support generation script ([#1568](https://github.com/solana-foundation/solana-developer-platform/pull/1568)) ([8304d46](https://github.com/solana-foundation/solana-developer-platform/commit/8304d4644bf0b59225c033f72c62dfe7868be641))
* **ci:** continuous prod deploy via a single path-filtered deploy orchestrator ([#1544](https://github.com/solana-foundation/solana-developer-platform/pull/1544)) ([35be4cf](https://github.com/solana-foundation/solana-developer-platform/commit/35be4cf973b13c1324bfb6b389e91a095e9fb573))
* **web:** compact asset header + sidebar account menu ([#1567](https://github.com/solana-foundation/solana-developer-platform/pull/1567)) ([df638e7](https://github.com/solana-foundation/solana-developer-platform/commit/df638e7b094b299e9559055083685f0b22ebe876))
* **earn:** remove the Embedded Yield UI builder for a direct integration guide ([#1557](https://github.com/solana-foundation/solana-developer-platform/pull/1557)) ([a1aa522](https://github.com/solana-foundation/solana-developer-platform/commit/a1aa522de37d102759f5a6d5903a2162df686961))
* **earn:** external-wallet activity + earnings reads, full-loop embedded-yield integration ([#1556](https://github.com/solana-foundation/solana-developer-platform/pull/1556)) ([1fbc813](https://github.com/solana-foundation/solana-developer-platform/commit/1fbc8131b79783b65c40be15cebd2d7d06769db9))
* **helius:** support simplified shield, withdraw and private transfers ([#1534](https://github.com/solana-foundation/solana-developer-platform/pull/1534)) ([2fb220d](https://github.com/solana-foundation/solana-developer-platform/commit/2fb220db432126d4d3ef8ef3dc15b11574ef44cb))
* **markets:** align Treasury workspace with Figma ([#1553](https://github.com/solana-foundation/solana-developer-platform/pull/1553)) ([762707c](https://github.com/solana-foundation/solana-developer-platform/commit/762707cf1c753ad57c9841e732eeddf2868d4a3e))
* **payments:** use exact SDP wallet IDs for execution ([#1509](https://github.com/solana-foundation/solana-developer-platform/pull/1509)) ([9099e50](https://github.com/solana-foundation/solana-developer-platform/commit/9099e506ef81184021884a3306cf03db12819613))
* **ci:** deploy the signed, attested release image instead of rebuilding it ([#1519](https://github.com/solana-foundation/solana-developer-platform/pull/1519)) ([0e40cf6](https://github.com/solana-foundation/solana-developer-platform/commit/0e40cf6488ad920222396e6f5b6f6f63bcb6fa8a))
* **api:** add exact runtime execution admission ([#1473](https://github.com/solana-foundation/solana-developer-platform/pull/1473)) ([6f6ba12](https://github.com/solana-foundation/solana-developer-platform/commit/6f6ba12e3e0a1cdcfda30b750a6a7bad333a688f))

### Bug Fixes

* **ci:** grant packages read to the prod deploy lane so the orchestrator can start ([#1578](https://github.com/solana-foundation/solana-developer-platform/pull/1578)) ([28aa763](https://github.com/solana-foundation/solana-developer-platform/commit/28aa763bbec1fb72fe0fce7d798013223d7d8d2e))
* **ci:** route vendor drift to the alerts webhook, not the deploy channel ([#1566](https://github.com/solana-foundation/solana-developer-platform/pull/1566)) ([23e22fd](https://github.com/solana-foundation/solana-developer-platform/commit/23e22fd89ba54e5dcd4fcee9cfc6af127cacbb74))
* **cron:** emit sdp_cron_run proof-of-life for feature-gated ticks ([#1561](https://github.com/solana-foundation/solana-developer-platform/pull/1561)) ([9cf0de7](https://github.com/solana-foundation/solana-developer-platform/commit/9cf0de7c8d66f8e80b125575b350292ebf16e92b))
* **api:** run tsx through node so dev:local starts on Windows ([#1525](https://github.com/solana-foundation/solana-developer-platform/pull/1525)) ([891ac0b](https://github.com/solana-foundation/solana-developer-platform/commit/891ac0b405ae74d3103c8784bb795463b4f3bba9))
* **private-channels:** verify project RPC deployment ([#1550](https://github.com/solana-foundation/solana-developer-platform/pull/1550)) ([ca2a84c](https://github.com/solana-foundation/solana-developer-platform/commit/ca2a84c874c0348f27e02dd743f482e638999ce4))
* **web:** finish private channels connection setup ([#1549](https://github.com/solana-foundation/solana-developer-platform/pull/1549)) ([16fa412](https://github.com/solana-foundation/solana-developer-platform/commit/16fa412d49bb26dccc809b9c39a25e5bbf7f2169))
* **payments:** complete MoonPay off-ramp settlement flow ([#1528](https://github.com/solana-foundation/solana-developer-platform/pull/1528)) ([9f28d2a](https://github.com/solana-foundation/solana-developer-platform/commit/9f28d2a2638c07586614a3d2efee7283af5d519c))

### Maintenance

* **earn:** stop pinning surfaced-shelf size in workspace tests ([#1581](https://github.com/solana-foundation/solana-developer-platform/pull/1581)) ([a7ced02](https://github.com/solana-foundation/solana-developer-platform/commit/a7ced02e613368da00cbc3e7b75decfac2796153))
* authenticate CI and deploy workflows to Doppler via OIDC ([#1571](https://github.com/solana-foundation/solana-developer-platform/pull/1571)) ([3cfe807](https://github.com/solana-foundation/solana-developer-platform/commit/3cfe807daedf758b449c47bc221f1821b3ee35d2))
* UI flow matrix with dashboard route audit ([#1551](https://github.com/solana-foundation/solana-developer-platform/pull/1551)) ([7d00728](https://github.com/solana-foundation/solana-developer-platform/commit/7d00728ee02a27725aa0c0f329b63d4758e538e9))
* **ramps:** remove dead redirectUrl / RAMP_REDIRECT_ALLOWED_HOSTS stack ([#1565](https://github.com/solana-foundation/solana-developer-platform/pull/1565)) ([ad1969b](https://github.com/solana-foundation/solana-developer-platform/commit/ad1969bf76805288b47b8f6fa9a65069d1a745a9))
* **veda:** reach the private @vedatech npm scope, and make Veda key… ([#1412](https://github.com/solana-foundation/solana-developer-platform/pull/1412)) ([1f7e7af](https://github.com/solana-foundation/solana-developer-platform/commit/1f7e7afa41834b669e54c40c174ba6338e6432e8))
* **deps:** upgrade @solana/kit 7.1.1 ([#1490](https://github.com/solana-foundation/solana-developer-platform/pull/1490)) ([e1c9f44](https://github.com/solana-foundation/solana-developer-platform/commit/e1c9f441daefd76c499e20a3b8b8fc0eea71fd75))

### Other Changes

* **helius:** remove the Rust Rings gateway sidecar ([#1576](https://github.com/solana-foundation/solana-developer-platform/pull/1576)) ([36a6dc6](https://github.com/solana-foundation/solana-developer-platform/commit/36a6dc626d9533376a2f5925e2a6ae8b1d4c6753))

## [0.69.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.68.0...v0.69.0) (2026-08-31)

### Features

* **earn:** add partner position reads ([#1524](https://github.com/solana-foundation/solana-developer-platform/pull/1524)) ([f84bdb3](https://github.com/solana-foundation/solana-developer-platform/commit/f84bdb310481165d7e6e377514ad9b6e8bc845c7))
* **earn:** rename dashboard to Embedded Yield ([#1514](https://github.com/solana-foundation/solana-developer-platform/pull/1514)) ([b5cdc02](https://github.com/solana-foundation/solana-developer-platform/commit/b5cdc02c46827498ad03145a908e021a9314a0f5))
* **observability:** live verification — cron proof-of-life, error events, dev API/UI smoke, coverage ratchets ([#1522](https://github.com/solana-foundation/solana-developer-platform/pull/1522)) ([d77687e](https://github.com/solana-foundation/solana-developer-platform/commit/d77687e377ef40c318b7ab39532397fb5d62c436))
* **payments:** MoonPay lifecycle, transferId polling, counterparty provider links ([#1513](https://github.com/solana-foundation/solana-developer-platform/pull/1513)) ([5abe562](https://github.com/solana-foundation/solana-developer-platform/commit/5abe56288819e43519c6b4c1e100d6e942f9b359))

### Bug Fixes

* **rpc:** constrain a project to one live connection per provider ([#1511](https://github.com/solana-foundation/solana-developer-platform/pull/1511)) ([4afc203](https://github.com/solana-foundation/solana-developer-platform/commit/4afc203a7793d9eb903882e16c2d0dad6c80db3b))
* **credentials:** accept the canonical project number in GCP secret refs ([#1526](https://github.com/solana-foundation/solana-developer-platform/pull/1526)) ([af714be](https://github.com/solana-foundation/solana-developer-platform/commit/af714be9c6548be07a8740c3b5bc1e24b0f066e2))
* **api:** HOO-1006 ramp session binding ([#1450](https://github.com/solana-foundation/solana-developer-platform/pull/1450)) ([d467f6c](https://github.com/solana-foundation/solana-developer-platform/commit/d467f6c12fb9e4c9a6656d211e8f4b558503577e))
* **web:** expand a side-menu section when its top-level item is followed ([#1508](https://github.com/solana-foundation/solana-developer-platform/pull/1508)) ([d9f16d6](https://github.com/solana-foundation/solana-developer-platform/commit/d9f16d604c9179715d36742dfe9115df8fb73caa))

### Performance Improvements

* **ci:** v8 coverage provider for sdp-api ([#1531](https://github.com/solana-foundation/solana-developer-platform/pull/1531)) ([e887959](https://github.com/solana-foundation/solana-developer-platform/commit/e887959aa8a074878c5c09feedca5ba960321a9e))

### Refactors

* **web:** consolidate SWR query keys into per-feature factories ([#1529](https://github.com/solana-foundation/solana-developer-platform/pull/1529)) ([e1ff62f](https://github.com/solana-foundation/solana-developer-platform/commit/e1ff62f0baf7c5ceb9c8d4ee5e9d5b518c790f3a))

### Maintenance

* **vendor:** scheduled drift check for pinned third-party assets ([#1502](https://github.com/solana-foundation/solana-developer-platform/pull/1502)) ([f0f7053](https://github.com/solana-foundation/solana-developer-platform/commit/f0f7053fc2265432c3bba8c8a6a53b7bf9e2c714))
* **slack:** prod-only deploy notifications with commit context ([#1521](https://github.com/solana-foundation/solana-developer-platform/pull/1521)) ([ada65de](https://github.com/solana-foundation/solana-developer-platform/commit/ada65de03e62032bc1bf49893e7ca9e86e38c580))
* **smoke:** remove Actions prod leg, superseded by Cloud Run canary ([#1516](https://github.com/solana-foundation/solana-developer-platform/pull/1516)) ([3e9f94b](https://github.com/solana-foundation/solana-developer-platform/commit/3e9f94bb97a35b103b9066ed6d8f7f4e5569a55b))

## [0.68.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.67.1...v0.68.0) (2026-08-28)

### Features

* **earn:** translate vault simulation errors into readable verdicts ([#1512](https://github.com/solana-foundation/solana-developer-platform/pull/1512)) ([51509cb](https://github.com/solana-foundation/solana-developer-platform/commit/51509cb09d6a2a5fcd83d094e56a958f4f1d304d))
* **earn:** deposit and exit for external wallets SDP does not custody (PRO-1722) ([#1495](https://github.com/solana-foundation/solana-developer-platform/pull/1495)) ([162d669](https://github.com/solana-foundation/solana-developer-platform/commit/162d66911a0ff03ee45ce6688e820e0dd6ecb7f5))
* **rpc:** scope BYOK connections to a project and check them on save ([#1482](https://github.com/solana-foundation/solana-developer-platform/pull/1482)) ([9602c47](https://github.com/solana-foundation/solana-developer-platform/commit/9602c47fefb92ee440c873fba5686d5544bba0f1))
* **helius:** implement Rings identity provisioning, shielded reads, and shield deposits ([#1500](https://github.com/solana-foundation/solana-developer-platform/pull/1500)) ([9fffdad](https://github.com/solana-foundation/solana-developer-platform/commit/9fffdad60c0d26c5d57eb6bd93a1b576b52d74df))
* **payments:** log and capture swallowed ramp provider estimate errors ([#1492](https://github.com/solana-foundation/solana-developer-platform/pull/1492)) ([1777e4a](https://github.com/solana-foundation/solana-developer-platform/commit/1777e4a1e2d70e5f005211f65d5080eb4ac697c9))
* **earn:** catalogue mainnet strategies in sandbox behind a cluster toggle (PRO-1742) ([#1485](https://github.com/solana-foundation/solana-developer-platform/pull/1485)) ([a83bb8c](https://github.com/solana-foundation/solana-developer-platform/commit/a83bb8cc09376240801cdd52e2894e94f9ff0a3d))
* **earn:** add persistent button integration builder ([#1470](https://github.com/solana-foundation/solana-developer-platform/pull/1470)) ([60270db](https://github.com/solana-foundation/solana-developer-platform/commit/60270db5aeee6954c0d537bcd5ac1aadd4830c0a))
* **private-channels:** use project RPC configuration ([#1487](https://github.com/solana-foundation/solana-developer-platform/pull/1487)) ([836c748](https://github.com/solana-foundation/solana-developer-platform/commit/836c74871c196ec3a9b69f619b406357ff785c0d))
* **docs:** update docs to reflect new changes ([#860](https://github.com/solana-foundation/solana-developer-platform/pull/860)) ([9628cfc](https://github.com/solana-foundation/solana-developer-platform/commit/9628cfc045a81e923e9bef944f9ff069a09a0825))
* **earn:** drop the mechanism-split movement tables (PRO-1705) ([#1411](https://github.com/solana-foundation/solana-developer-platform/pull/1411)) ([0ea6d86](https://github.com/solana-foundation/solana-developer-platform/commit/0ea6d86cd57408f45a83d30047fcfe657f0d3796))
* **web:** PRO-1723 show available cash, deployed and remaining on the Treasury overview ([#1468](https://github.com/solana-foundation/solana-developer-platform/pull/1468)) ([10056c1](https://github.com/solana-foundation/solana-developer-platform/commit/10056c1dd710ceb31f7ae65787766b0286187d8f))

### Bug Fixes

* **security:** resolve GitHub dependency and CodeQL alerts ([#1515](https://github.com/solana-foundation/solana-developer-platform/pull/1515)) ([655c310](https://github.com/solana-foundation/solana-developer-platform/commit/655c310bd964e6142efe58d8ae203ee469242d71))
* **deploy:** roll the reconciliation worker image with prod releases ([#1488](https://github.com/solana-foundation/solana-developer-platform/pull/1488)) ([2256b2e](https://github.com/solana-foundation/solana-developer-platform/commit/2256b2eb87f73c3af0fc4eb2f0f8f5746f0484d2))
* **deploy:** roll the reconciliation worker image with dev releases ([#1479](https://github.com/solana-foundation/solana-developer-platform/pull/1479)) ([6224dd4](https://github.com/solana-foundation/solana-developer-platform/commit/6224dd405029e0741f4715e8ae2ba43b4152935f))
* **i18n:** retranslate stale catalog entries instead of wedging the release flow ([#1437](https://github.com/solana-foundation/solana-developer-platform/pull/1437)) ([68a17d8](https://github.com/solana-foundation/solana-developer-platform/commit/68a17d865836257ed0fdfc22cef6c147de5f9a7a))
* **cron:** give managed monitors a check-in margin covering job startup ([#1483](https://github.com/solana-foundation/solana-developer-platform/pull/1483)) ([73d8611](https://github.com/solana-foundation/solana-developer-platform/commit/73d8611b0d0c141e4c75e80085e288c5d5047595))
* **api:** align managed reconciliation monitors ([#1453](https://github.com/solana-foundation/solana-developer-platform/pull/1453)) ([ef8be64](https://github.com/solana-foundation/solana-developer-platform/commit/ef8be643edeb9855e24dc911e82dc47f1778d954))
* **cron:** wait for working egress before running the reconciliation ticks ([#1474](https://github.com/solana-foundation/solana-developer-platform/pull/1474)) ([4531125](https://github.com/solana-foundation/solana-developer-platform/commit/45311254f3a5550dbb0735cbfcfcd8f3b99deb47))

### Documentation

* **earn:** unstale the Kamino browse-only troubleshooting rows ([#1484](https://github.com/solana-foundation/solana-developer-platform/pull/1484)) ([51b7a3d](https://github.com/solana-foundation/solana-developer-platform/commit/51b7a3d18accb334725b155ff4f6e1689875b31f))

### Refactors

* **counterparties:** rip stored pii and the bank_account kind from the contract ([#1507](https://github.com/solana-foundation/solana-developer-platform/pull/1507)) ([f98a03a](https://github.com/solana-foundation/solana-developer-platform/commit/f98a03af67bcfbe0b1e6deb098f1119148fb472d))
* **counterparties:** drop pii encryption code paths and shorten ids to cpty_ ([#1499](https://github.com/solana-foundation/solana-developer-platform/pull/1499)) ([6167803](https://github.com/solana-foundation/solana-developer-platform/commit/61678039b6f4538fbf8777d41b3855d9e50055ef))
* **counterparties:** remove pii dual writes and drop encryption code paths ([#1498](https://github.com/solana-foundation/solana-developer-platform/pull/1498)) ([98aabf3](https://github.com/solana-foundation/solana-developer-platform/commit/98aabf3a29d2765460e3e0654853e265f046a496))
* **private-channels:** move administration to integrations ([#1481](https://github.com/solana-foundation/solana-developer-platform/pull/1481)) ([c4c9ee5](https://github.com/solana-foundation/solana-developer-platform/commit/c4c9ee597d774b926c0323d3e35e5e6812070141))
* **issuance:** grid-only asset list with wallet-style cards ([#1476](https://github.com/solana-foundation/solana-developer-platform/pull/1476)) ([2e9ad92](https://github.com/solana-foundation/solana-developer-platform/commit/2e9ad921cdcad579fd37c624aa57952eb1b2d6d9))

### Maintenance

* **smoke:** canary with prod leg, Loki-reported for consecutive-failure alerting ([#1506](https://github.com/solana-foundation/solana-developer-platform/pull/1506)) ([56ff044](https://github.com/solana-foundation/solana-developer-platform/commit/56ff044629853821484ae58b31edc2725eb248a0))
* **smoke:** stop the smoke build from creating Sentry releases ([#1504](https://github.com/solana-foundation/solana-developer-platform/pull/1504)) ([b3c6f6c](https://github.com/solana-foundation/solana-developer-platform/commit/b3c6f6cfbfeaa1659b136f327a84d8fab40e3b71))
* **smoke:** gate release promotions on the dev smoke, plus a 30-minute heartbeat ([#1494](https://github.com/solana-foundation/solana-developer-platform/pull/1494)) ([d3a1bfd](https://github.com/solana-foundation/solana-developer-platform/commit/d3a1bfdcfb8336aeb94b86579bfd8a63159923f5))
* **web:** wire sdp-web unit tests into CI by renaming test:unit to test ([#1491](https://github.com/solana-foundation/solana-developer-platform/pull/1491)) ([025808c](https://github.com/solana-foundation/solana-developer-platform/commit/025808ca2ef66c57a5a2aa57da78dc2b21e7a54f))
* **counterparties:** remove the pii migration script and job wiring ([#1497](https://github.com/solana-foundation/solana-developer-platform/pull/1497)) ([d4fcba6](https://github.com/solana-foundation/solana-developer-platform/commit/d4fcba6a0a2d78eca47f0bba63d06b0e43efbf05))
* **payments:** add a feature flag for it ([#1496](https://github.com/solana-foundation/solana-developer-platform/pull/1496)) ([16b718b](https://github.com/solana-foundation/solana-developer-platform/commit/16b718b6aa75b6ec31f7db5b573b199f0c9c3adb))
* **web:** consolidate e2e bootstrap into managed session helpers ([#1478](https://github.com/solana-foundation/solana-developer-platform/pull/1478)) ([5d62c5e](https://github.com/solana-foundation/solana-developer-platform/commit/5d62c5e5dd540ab2c5419bdc50085c341bae9c96))
* **deps:** bump the solana group with 8 updates ([#1458](https://github.com/solana-foundation/solana-developer-platform/pull/1458)) ([f68941e](https://github.com/solana-foundation/solana-developer-platform/commit/f68941e4f5c9105fa106ea9a250b181f20f297bc))

## [0.67.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.67.0...v0.67.1) (2026-08-24)

### Maintenance

* **deps:** bump motion from 12.43.0 to 13.1.0 ([#1462](https://github.com/solana-foundation/solana-developer-platform/pull/1462)) ([113f015](https://github.com/solana-foundation/solana-developer-platform/commit/113f015d7646255c5389fbaf89fe411b21a042c2))

## [0.67.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.66.0...v0.67.0) (2026-08-24)

### Features

* **web:** PRO-1719 present the two Earn paths on a Markets landing page ([#1465](https://github.com/solana-foundation/solana-developer-platform/pull/1465)) ([146adfd](https://github.com/solana-foundation/solana-developer-platform/commit/146adfdba791a4e03c394562a15f2f8af307105f))
* **earn:** sponsor vault movements through Kora and give the share-ATA rent back (PRO-1736) ([#1446](https://github.com/solana-foundation/solana-developer-platform/pull/1446)) ([188486b](https://github.com/solana-foundation/solana-developer-platform/commit/188486b9ac3b6a28a45b798aa89c16a5ecd380f4))
* **earn:** add Kamino vault withdrawals ([#1439](https://github.com/solana-foundation/solana-developer-platform/pull/1439)) ([4a233db](https://github.com/solana-foundation/solana-developer-platform/commit/4a233db503dbd03be48c7ab1a4ea44268a4e67fe))
* **helius:** add the Helius Rings shielded wallet module ([#1438](https://github.com/solana-foundation/solana-developer-platform/pull/1438)) ([ac8fe3a](https://github.com/solana-foundation/solana-developer-platform/commit/ac8fe3ae949b71e4d24f0a8aaae21e3142606005))
* **payments:** cross-check Solana Pay settlement via verifyTransactionLanded ([#1431](https://github.com/solana-foundation/solana-developer-platform/pull/1431)) ([ac8564d](https://github.com/solana-foundation/solana-developer-platform/commit/ac8564d7bb262753d21e7cedd9ac310ce73be140))
* **rpc:** reusable verified-confirmation helper for on-chain writes ([#1430](https://github.com/solana-foundation/solana-developer-platform/pull/1430)) ([5e2d693](https://github.com/solana-foundation/solana-developer-platform/commit/5e2d693be19eceaaefd4d1b4dcc33582231114a3))
* **earn:** serve every Earn read from the unified ledger, settle to finalized, add the cross-provider feed (PRO-1705) ([#1409](https://github.com/solana-foundation/solana-developer-platform/pull/1409)) ([ba384bb](https://github.com/solana-foundation/solana-developer-platform/commit/ba384bb43666514696842537cfc72dc67ead01bc))

### Bug Fixes

* **rpc:** retry transient failures on signature-status and block-height reads ([#1463](https://github.com/solana-foundation/solana-developer-platform/pull/1463)) ([ed5a8e1](https://github.com/solana-foundation/solana-developer-platform/commit/ed5a8e13dd123dba565ff6a051809dc3bce1d753))
* **api:** HOO-1015 Deepsec: preserve controls during partial wallet-policy updates ([#1208](https://github.com/solana-foundation/solana-developer-platform/pull/1208)) ([a6cbf58](https://github.com/solana-foundation/solana-developer-platform/commit/a6cbf58a4d07bd9fdec3d9da14c782c7ae49e2b7))
* **rpc:** destroy the stored secret when a BYOK connection is deactivated ([#1442](https://github.com/solana-foundation/solana-developer-platform/pull/1442)) ([54bb79d](https://github.com/solana-foundation/solana-developer-platform/commit/54bb79d3458f0a728e1d48b5ec457646a4cd1adf))
* **payments:** extend durable submission to batches and recurring ([#1455](https://github.com/solana-foundation/solana-developer-platform/pull/1455)) ([d594203](https://github.com/solana-foundation/solana-developer-platform/commit/d59420375485322cd26e6f7a3164fa425fee687a))
* **payments:** persist signed transfers before broadcast ([#1454](https://github.com/solana-foundation/solana-developer-platform/pull/1454)) ([521bffb](https://github.com/solana-foundation/solana-developer-platform/commit/521bffb5795122e44cc24e68476ba4e7faeaedde))
* **custody:** fail closed on legacy custody encryption and refuse local signing from stored config ([#1441](https://github.com/solana-foundation/solana-developer-platform/pull/1441)) ([6ca4d22](https://github.com/solana-foundation/solana-developer-platform/commit/6ca4d228f99e3b140dfabf04be82a42de7699c97))
* **payments:** make the recurring detail amount label match exactly one node ([#1445](https://github.com/solana-foundation/solana-developer-platform/pull/1445)) ([ba3d10c](https://github.com/solana-foundation/solana-developer-platform/commit/ba3d10c0788474a4615ad16cbece213fad891584))
* **custody:** prohibit platform-held signing keys in managed deployments ([#1444](https://github.com/solana-foundation/solana-developer-platform/pull/1444)) ([772acee](https://github.com/solana-foundation/solana-developer-platform/commit/772aceef077a9df39c276b983595a1d0ba82a646))
* **rpc:** classify transient Solana JSON-RPC server codes as retryable ([#1432](https://github.com/solana-foundation/solana-developer-platform/pull/1432)) ([92db497](https://github.com/solana-foundation/solana-developer-platform/commit/92db497f186734790bb84227b4fac98633502a1a))
* **ci:** pin actions to commit SHAs and stop interpolating changed paths into shell ([#1404](https://github.com/solana-foundation/solana-developer-platform/pull/1404)) ([ba00967](https://github.com/solana-foundation/solana-developer-platform/commit/ba0096739e9d38616e8db27efa3f1dea6d1b8c1e))

### Documentation

* **payments:** refresh ramp provider integration skills ([#1464](https://github.com/solana-foundation/solana-developer-platform/pull/1464)) ([0de2de8](https://github.com/solana-foundation/solana-developer-platform/commit/0de2de8ad20e7f871111e6e688745d7fe16dea2a))

### Refactors

* **web:** markets landing follow-ups from post-merge review ([#1467](https://github.com/solana-foundation/solana-developer-platform/pull/1467)) ([c686d92](https://github.com/solana-foundation/solana-developer-platform/commit/c686d922f9f03ed36092e383dd798eec493caed8))
* **rpc:** use kit primitives for airdrop and commitment ordering ([#1440](https://github.com/solana-foundation/solana-developer-platform/pull/1440)) ([8e56b4f](https://github.com/solana-foundation/solana-developer-platform/commit/8e56b4f0b4283e929d476491f118ff21ce0931f1))
* **earn:** flip Earn writes to the unified ledger and retire the split tables' code (PRO-1705) ([#1410](https://github.com/solana-foundation/solana-developer-platform/pull/1410)) ([14b18be](https://github.com/solana-foundation/solana-developer-platform/commit/14b18be88d4e2087d648f2de2ccce2dda6b55a0b))

### Maintenance

* **deps:** bump the actions group across 1 directory with 4 updates ([#1466](https://github.com/solana-foundation/solana-developer-platform/pull/1466)) ([28ebc9e](https://github.com/solana-foundation/solana-developer-platform/commit/28ebc9e82951a2e2814aa5620ca01ab528455d46))
* **skills:** share agent workflows across Claude and Codex ([#1428](https://github.com/solana-foundation/solana-developer-platform/pull/1428)) ([8b0c3e7](https://github.com/solana-foundation/solana-developer-platform/commit/8b0c3e7c3dd71242913a391484c3aa7a9b9e58bf))

## [0.66.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.65.0...v0.66.0) (2026-08-20)

### Features

* **earn:** add the unified movement ledger and dual-write into it (PRO-1705) ([#1408](https://github.com/solana-foundation/solana-developer-platform/pull/1408)) ([effaa2c](https://github.com/solana-foundation/solana-developer-platform/commit/effaa2c27e7eee1b9400a9d009153bb37382e3a9))
* **helius:** Rings gateway skeleton, signed router, WalletAuthority, and container ([#1407](https://github.com/solana-foundation/solana-developer-platform/pull/1407)) ([8610d42](https://github.com/solana-foundation/solana-developer-platform/commit/8610d4283de45cab4d5a0634820fe8e4393e04ad))
* **earn:** persist an in-flight vault deposit and poll it to a terminal state ([#1399](https://github.com/solana-foundation/solana-developer-platform/pull/1399)) ([3295539](https://github.com/solana-foundation/solana-developer-platform/commit/32955395f613bbb9da35bc3d7ed0d6546dfff668))
* **web:** bring your own RPC credentials from the provider page ([#1347](https://github.com/solana-foundation/solana-developer-platform/pull/1347)) ([72e9a9b](https://github.com/solana-foundation/solana-developer-platform/commit/72e9a9b08c9753e3afefceed5c1b7d6603e08ad5))
* **api:** resolve stored RPC connections in the relay ([#1346](https://github.com/solana-foundation/solana-developer-platform/pull/1346)) ([01e524d](https://github.com/solana-foundation/solana-developer-platform/commit/01e524d6aa3ed02ca43f8865b3820aa699792459))
* **api:** persist tenant-scoped RPC connections ([#1345](https://github.com/solana-foundation/solana-developer-platform/pull/1345)) ([fa591a5](https://github.com/solana-foundation/solana-developer-platform/commit/fa591a54ce8604172b371c6c8e567be1bb820ea1))
* **api:** run the full reconciliation surface on the managed cron job (PRO-1715) ([#1403](https://github.com/solana-foundation/solana-developer-platform/pull/1403)) ([7c0e7a4](https://github.com/solana-foundation/solana-developer-platform/commit/7c0e7a4e20e5c179794fcece3893126021bc52fe))
* **api:** migrate nested custody secrets to KMS envelopes in the backfill ([#1376](https://github.com/solana-foundation/solana-developer-platform/pull/1376)) ([fb6d252](https://github.com/solana-foundation/solana-developer-platform/commit/fb6d25212a01ba96f1280359f7ffe07184162c33))
* **api:** support Custody Connections in API keys and policies(HOO-1022) ([#1336](https://github.com/solana-foundation/solana-developer-platform/pull/1336)) ([abdf145](https://github.com/solana-foundation/solana-developer-platform/commit/abdf145dd5216eead6ce57d291f802e6f1707851))
* **api:** move request-body validation to route-level middleware ([#1373](https://github.com/solana-foundation/solana-developer-platform/pull/1373)) ([76c2dfa](https://github.com/solana-foundation/solana-developer-platform/commit/76c2dfadfee6e51d710fb03315598afc39639e09))
* **web:** manage the RPC provider from its integration detail page ([#1344](https://github.com/solana-foundation/solana-developer-platform/pull/1344)) ([2f93f25](https://github.com/solana-foundation/solana-developer-platform/commit/2f93f251f078029530e008bf3a7f2ac0fbd12185))
* **web:** list custody connections on the wallets surface ([#1308](https://github.com/solana-foundation/solana-developer-platform/pull/1308)) ([8108697](https://github.com/solana-foundation/solana-developer-platform/commit/8108697fd3ec99d278e6fca5f55f392ff17b93de))

### Bug Fixes

* **payments:** finalize confirmed transfers and standardize the reconciliation job (PRO-1713) ([#1402](https://github.com/solana-foundation/solana-developer-platform/pull/1402)) ([59189ed](https://github.com/solana-foundation/solana-developer-platform/commit/59189edf4ab7ac25e828c2782ef7f6d80ec3fb1c))
* **api:** send tenant RPC egress through the address guard ([#1405](https://github.com/solana-foundation/solana-developer-platform/pull/1405)) ([6878070](https://github.com/solana-foundation/solana-developer-platform/commit/6878070e72fb9910262db7e25610b91d494e679a))

## [0.65.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.64.0...v0.65.0) (2026-08-19)

### Features

* **earn:** add Treasury Solutions with live custody balances and vault positions ([#1397](https://github.com/solana-foundation/solana-developer-platform/pull/1397)) ([9792cf9](https://github.com/solana-foundation/solana-developer-platform/commit/9792cf923e20c1d6a681a6539498a4e5b2f3e66e))

### Bug Fixes

* **web:** resolve token mints to symbols on ramp success and asset breakdown ([#1377](https://github.com/solana-foundation/solana-developer-platform/pull/1377)) ([c9cc500](https://github.com/solana-foundation/solana-developer-platform/commit/c9cc500d77cf459c375a52d701395f17caa448d8))

## [0.64.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.63.0...v0.64.0) (2026-08-19)

### Features

* **web:** add Earn vault deposit and vault position BFF routes ([#1395](https://github.com/solana-foundation/solana-developer-platform/pull/1395)) ([f9ee6dc](https://github.com/solana-foundation/solana-developer-platform/commit/f9ee6dcc827ea0ef880c1909a4810d6ab3ad9517))
* **web:** let dashboard routes forward opt-in upstream headers ([#1394](https://github.com/solana-foundation/solana-developer-platform/pull/1394)) ([b81c9f1](https://github.com/solana-foundation/solana-developer-platform/commit/b81c9f1b14ca2cf722da60d77d0bf7c0b5476307))

### Bug Fixes

* **earn:** fail closed on malformed Ground responses and blend APY exactly ([#1392](https://github.com/solana-foundation/solana-developer-platform/pull/1392)) ([68c5628](https://github.com/solana-foundation/solana-developer-platform/commit/68c56287c470178d054073acb59c42ab14cb234b))

### Refactors

* **earn:** share program envelopes and payout capability via @sdp/types ([#1391](https://github.com/solana-foundation/solana-developer-platform/pull/1391)) ([456da99](https://github.com/solana-foundation/solana-developer-platform/commit/456da99cce0af19c8f6447cb5004f6116c642381))

### Maintenance

* deploy sdp-web to prod via Vercel git integration on release merges ([#1390](https://github.com/solana-foundation/solana-developer-platform/pull/1390)) ([4286ce3](https://github.com/solana-foundation/solana-developer-platform/commit/4286ce3be9ca6540f17280c6905a098a2857ff31))
* **earn:** remove the demo seed and its catalogue delist exemption ([#1393](https://github.com/solana-foundation/solana-developer-platform/pull/1393)) ([61ac1b5](https://github.com/solana-foundation/solana-developer-platform/commit/61ac1b58fc69ba1f16c63f3dc3e57c953ffc5276))

## [0.63.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.62.0...v0.63.0) (2026-08-18)

### Features

* **api:** add policy-gated Earn vault deposits ([#1353](https://github.com/solana-foundation/solana-developer-platform/pull/1353)) ([f7b4eff](https://github.com/solana-foundation/solana-developer-platform/commit/f7b4eff9bf1fdb0ea70a45391ad5c9937e50b92f))
* **web:** move Earn onto the standard header-tab skeleton ([#1374](https://github.com/solana-foundation/solana-developer-platform/pull/1374)) ([4cea7cb](https://github.com/solana-foundation/solana-developer-platform/commit/4cea7cb42c53a8e16e4a343dae8add8fcbcda0e8))
* HOO-1018 DeepSec: enforce organization access settings and invitation binding ([#1207](https://github.com/solana-foundation/solana-developer-platform/pull/1207)) ([c1ccfc8](https://github.com/solana-foundation/solana-developer-platform/commit/c1ccfc8fa3a806b01d6e4b19ec3807e0b0d79e2d))
* **api:** add the Earn vault execution runtime ([#1352](https://github.com/solana-foundation/solana-developer-platform/pull/1352)) ([236dd40](https://github.com/solana-foundation/solana-developer-platform/commit/236dd405e5d9b577cbf88eaf2e7315b604dca380))
* **api:** add the Earn vault movement ledger ([#1351](https://github.com/solana-foundation/solana-developer-platform/pull/1351)) ([807f802](https://github.com/solana-foundation/solana-developer-platform/commit/807f802141df06b24af1eb150bca5eff29b67660))
* **earn:** add Kamino vault execution contracts ([#1350](https://github.com/solana-foundation/solana-developer-platform/pull/1350)) ([88aaab4](https://github.com/solana-foundation/solana-developer-platform/commit/88aaab4328b9b906571678c6f1bc96f07e9cf86d))
* **web:** add the guidance primitives ([#1349](https://github.com/solana-foundation/solana-developer-platform/pull/1349)) ([1e5d9fe](https://github.com/solana-foundation/solana-developer-platform/commit/1e5d9febd2a28846478c3d43e52dc7827774f4ba))
* **earn:** surface providers from one declaration and restructure the workspace into tabs ([#1340](https://github.com/solana-foundation/solana-developer-platform/pull/1340)) ([f3693f3](https://github.com/solana-foundation/solana-developer-platform/commit/f3693f3903fa91b7c77ecf88687480f3a4192d62))
* **earn:** add Kamino as a catalogue-only vault provider ([#1300](https://github.com/solana-foundation/solana-developer-platform/pull/1300)) ([8397212](https://github.com/solana-foundation/solana-developer-platform/commit/83972128e6e325ea0e3731494f519798dcf588f2))
* **earn:** sort the strategy catalogue by pool size and APY ([#1334](https://github.com/solana-foundation/solana-developer-platform/pull/1334)) ([e8e7ad5](https://github.com/solana-foundation/solana-developer-platform/commit/e8e7ad5c84f09b2c3e0f51e55e94b617a75b480e))
* **earn:** surface wallet USDC and curate strategies ([#1299](https://github.com/solana-foundation/solana-developer-platform/pull/1299)) ([f27f6f3](https://github.com/solana-foundation/solana-developer-platform/commit/f27f6f34121c51c6a08e707a179eacd00116ec5f))

### Bug Fixes

* **sponsorship:** defer the config-unavailability trip behind a consecutive-failure threshold ([#1368](https://github.com/solana-foundation/solana-developer-platform/pull/1368)) ([990e7fc](https://github.com/solana-foundation/solana-developer-platform/commit/990e7fced10e08bf4cebf38404c0d19966520d99))
* **web:** paint the route's own skeleton on cold load ([#1348](https://github.com/solana-foundation/solana-developer-platform/pull/1348)) ([400670e](https://github.com/solana-foundation/solana-developer-platform/commit/400670e19843265182b87a755c6afca26d77ec58))
* **policy:** reject unmatchable policy rules and ungate the signer check ([#1358](https://github.com/solana-foundation/solana-developer-platform/pull/1358)) ([8e5934d](https://github.com/solana-foundation/solana-developer-platform/commit/8e5934d1d55ec69cbb3843b9df3ac12399208eb3))
* **tests:** serialize the test-database reset with audit-ledger writers ([#1370](https://github.com/solana-foundation/solana-developer-platform/pull/1370)) ([8917156](https://github.com/solana-foundation/solana-developer-platform/commit/8917156d5bdbce5eba0d2eb94f02289462e07094))
* **ci:** install pnpm before the Vercel production build ([#1366](https://github.com/solana-foundation/solana-developer-platform/pull/1366)) ([24b6f1c](https://github.com/solana-foundation/solana-developer-platform/commit/24b6f1ce3d73b987240868a9a592869c0b0e5023))
* **payments:** retry connection failures and bound Kora call latency ([#1369](https://github.com/solana-foundation/solana-developer-platform/pull/1369)) ([7e1a1ae](https://github.com/solana-foundation/solana-developer-platform/commit/7e1a1aef0afea8930b14244e4a7d6e37dd1c1c99))
* **sponsorship:** auto-recover the breaker after transient Kora config outages ([#1361](https://github.com/solana-foundation/solana-developer-platform/pull/1361)) ([aab30b1](https://github.com/solana-foundation/solana-developer-platform/commit/aab30b1c128979f8ee719743a7b33bbc505110bb))
* **ci:** stage release commits off-branch so the release PR stays open ([#1357](https://github.com/solana-foundation/solana-developer-platform/pull/1357)) ([430ac73](https://github.com/solana-foundation/solana-developer-platform/commit/430ac73d3c9ebf67e31af71e1d2f43b425e1fbe7))
* **web:** mark failed and in-flight rows in the recent transactions card ([#1313](https://github.com/solana-foundation/solana-developer-platform/pull/1313)) ([8fb1e9c](https://github.com/solana-foundation/solana-developer-platform/commit/8fb1e9c49def8592ab2f7620c1b0a946914d89bf))
* **web:** swap private channels overview and playground tabs shallowly ([#1321](https://github.com/solana-foundation/solana-developer-platform/pull/1321)) ([fe20451](https://github.com/solana-foundation/solana-developer-platform/commit/fe2045150d6e0ada697bb423a3ec600b2cf1701c))
* **web:** resolve token labels in approvals amount/asset column ([#1314](https://github.com/solana-foundation/solana-developer-platform/pull/1314)) ([911509f](https://github.com/solana-foundation/solana-developer-platform/commit/911509fb0738aaa7e916612bac932ebfd8b41843))
* **api:** reuse pending approval when a recurring collection retries ([#1320](https://github.com/solana-foundation/solana-developer-platform/pull/1320)) ([33dfbcf](https://github.com/solana-foundation/solana-developer-platform/commit/33dfbcfc653187a5c0846d2c89eadc021dcdcc08))
* **web:** keep a single divider under the private channels tab strip ([#1317](https://github.com/solana-foundation/solana-developer-platform/pull/1317)) ([6a5790b](https://github.com/solana-foundation/solana-developer-platform/commit/6a5790bf87d19a1403ec6593653dafb69e1e98df))
* **web:** include SOL in the payments available balance card ([#1311](https://github.com/solana-foundation/solana-developer-platform/pull/1311)) ([7046c23](https://github.com/solana-foundation/solana-developer-platform/commit/7046c23c81978b5fd372240470e82e93cb486463))
* **web:** give wallet setup step indicator breathing room below the header ([#1310](https://github.com/solana-foundation/solana-developer-platform/pull/1310)) ([49d1090](https://github.com/solana-foundation/solana-developer-platform/commit/49d1090ee59bbbad564360e038ef5083fd2eb85d))

### Maintenance

* **deps:** bump pnpm/action-setup in the actions group ([#1367](https://github.com/solana-foundation/solana-developer-platform/pull/1367)) ([a943e82](https://github.com/solana-foundation/solana-developer-platform/commit/a943e823edf9133ff86666c0514575fac297b298))
* **deps:** bump undici override from 7.28.0 to 7.29.0 ([#1371](https://github.com/solana-foundation/solana-developer-platform/pull/1371)) ([6d7111c](https://github.com/solana-foundation/solana-developer-platform/commit/6d7111cc67a103243508a2ccab413db62d8c2bdf))
* run the Token Flows integration shard against real Kora ([#1360](https://github.com/solana-foundation/solana-developer-platform/pull/1360)) ([46ebb94](https://github.com/solana-foundation/solana-developer-platform/commit/46ebb94780c20f2eb8a884658019a1239a8c3754))

## [0.62.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.61.0...v0.62.0) (2026-08-14)

### Features

* **sponsorship:** emit structured money-path events ([#1286](https://github.com/solana-foundation/solana-developer-platform/pull/1286)) ([04102b3](https://github.com/solana-foundation/solana-developer-platform/commit/04102b3b2ddf5fc65d04c9a87a3b39f5fba9c320))
* **i18n:** add complete Vietnamese (vi) UI translation catalogs ([#1154](https://github.com/solana-foundation/solana-developer-platform/pull/1154)) ([3ecc2e3](https://github.com/solana-foundation/solana-developer-platform/commit/3ecc2e3b133e5f02d45fa4f232652f125bef5170))

### Bug Fixes

* **ci:** restore dashboard release deploys ([#1327](https://github.com/solana-foundation/solana-developer-platform/pull/1327)) ([465ed16](https://github.com/solana-foundation/solana-developer-platform/commit/465ed1669488e2c5b8aff7215e60214dcf7113cd))

### Maintenance

* **web:** general dashboard improvements ([#1324](https://github.com/solana-foundation/solana-developer-platform/pull/1324)) ([bf12555](https://github.com/solana-foundation/solana-developer-platform/commit/bf12555482b67a0e5e738b077a071620a53fb9b0))

## [0.61.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.60.0...v0.61.0) (2026-08-14)

### Features

* **policy:** author wallet transfer limits per asset (PRO-1684) ([#1306](https://github.com/solana-foundation/solana-developer-platform/pull/1306)) ([3486b68](https://github.com/solana-foundation/solana-developer-platform/commit/3486b68ceeac9e965954935e4e10cd2dbb3d5e6a))
* **helius:** add helius statemachine ([#1264](https://github.com/solana-foundation/solana-developer-platform/pull/1264)) ([dcf7b1d](https://github.com/solana-foundation/solana-developer-platform/commit/dcf7b1de7be686257974ee4387de40abdaf25436))
* **web:** deploy issuance tokens through Kora sponsorship only ([#1302](https://github.com/solana-foundation/solana-developer-platform/pull/1302)) ([eb1f07b](https://github.com/solana-foundation/solana-developer-platform/commit/eb1f07b5a37dc01b5e156da1501b31a1d4717a69))

### Bug Fixes

* **integration:** assert the reservation-ceiling invariant, not zero outflow ([#1316](https://github.com/solana-foundation/solana-developer-platform/pull/1316)) ([9ce567d](https://github.com/solana-foundation/solana-developer-platform/commit/9ce567dbd61924e6a8c5bbf29fda8442a3484b00))
* **ci:** deploy releases from protected main flow ([#1304](https://github.com/solana-foundation/solana-developer-platform/pull/1304)) ([499d02f](https://github.com/solana-foundation/solana-developer-platform/commit/499d02f4cb94e04428164bbd8549d963ca0c5014))

### Maintenance

* **deps:** bump the solana group with 5 updates ([#1231](https://github.com/solana-foundation/solana-developer-platform/pull/1231)) ([1333b70](https://github.com/solana-foundation/solana-developer-platform/commit/1333b70675e2d3de5d01cb7aa9f35263c2d5fd4f))
* **deps-dev:** bump jsdom from 26.1.0 to 30.0.1 ([#1193](https://github.com/solana-foundation/solana-developer-platform/pull/1193)) ([5f57dd3](https://github.com/solana-foundation/solana-developer-platform/commit/5f57dd3974c7e49d5edd3e2ada765449ac89b33b))

## [0.60.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.59.0...v0.60.0) (2026-08-13)

### Features

* **earn:** make the withdrawal preview the authority on available liquidity (PRO-1675) ([#1283](https://github.com/solana-foundation/solana-developer-platform/pull/1283)) ([a703867](https://github.com/solana-foundation/solana-developer-platform/commit/a703867d2e4b234a8c951b103cf453cd59088f42))
* **custody:** Add Connection wallet API parity ([#1250](https://github.com/solana-foundation/solana-developer-platform/pull/1250)) ([8fcdef0](https://github.com/solana-foundation/solana-developer-platform/commit/8fcdef0bd33ddf84be3646c655c125096825ec5c))
* **api:** add provider setup registry ([#1276](https://github.com/solana-foundation/solana-developer-platform/pull/1276)) ([6b50197](https://github.com/solana-foundation/solana-developer-platform/commit/6b501970b836bf7b8f017c91f3889002da43e332))
* enforce dynamic Kora sponsorship budgets ([#1060](https://github.com/solana-foundation/solana-developer-platform/pull/1060)) ([58e0e44](https://github.com/solana-foundation/solana-developer-platform/commit/58e0e44d0372069d9f429927823d23a808cc980d))
* **web:** surface Clerk org id in workspace switcher ([#1271](https://github.com/solana-foundation/solana-developer-platform/pull/1271)) ([540bc74](https://github.com/solana-foundation/solana-developer-platform/commit/540bc7409d6222018c1007664c6496a4c997b122))
* **web:** simplify Earn strategy selection ([#1267](https://github.com/solana-foundation/solana-developer-platform/pull/1267)) ([78242cf](https://github.com/solana-foundation/solana-developer-platform/commit/78242cf72fc13bf95f10e0c59ca4cfa6ee050655))
* **helius:** add simple dtos for helius operations ([#1241](https://github.com/solana-foundation/solana-developer-platform/pull/1241)) ([4184c3e](https://github.com/solana-foundation/solana-developer-platform/commit/4184c3ed043922574244dfc9ab4fbac3846ecea2))
* **earn:** many concurrent single-vault programs per provider (PRO-1670) ([#1256](https://github.com/solana-foundation/solana-developer-platform/pull/1256)) ([97716b6](https://github.com/solana-foundation/solana-developer-platform/commit/97716b67adb2cc2bc650fa286d6dd6167f3b66de))
* **web:** move integrations family filters into header tabs ([#1251](https://github.com/solana-foundation/solana-developer-platform/pull/1251)) ([3ff1003](https://github.com/solana-foundation/solana-developer-platform/commit/3ff1003784cc5fd863ad0fe1dd2d1dabc696236e))
* **web:** give platform.solana.com real social-card metadata ([#1253](https://github.com/solana-foundation/solana-developer-platform/pull/1253)) ([1333dba](https://github.com/solana-foundation/solana-developer-platform/commit/1333dba9497fc9930361e54588b66198efc60c99))
* **web:** install Privy from stored credentials in the setup flow ([#1126](https://github.com/solana-foundation/solana-developer-platform/pull/1126)) ([a7a076b](https://github.com/solana-foundation/solana-developer-platform/commit/a7a076b4f848906805c94553d351c13a1256efe5))
* **issuance:** Workflow Builder — event-driven automations for asset profiles (Phase 5) ([#1099](https://github.com/solana-foundation/solana-developer-platform/pull/1099)) ([912e8c9](https://github.com/solana-foundation/solana-developer-platform/commit/912e8c9e7fbbee9f629ff6011c5e11fdffca75c0))

### Bug Fixes

* **payments:** judge the fee-payer policy by its values, not by its shape ([#1295](https://github.com/solana-foundation/solana-developer-platform/pull/1295)) ([9d5f938](https://github.com/solana-foundation/solana-developer-platform/commit/9d5f938776d369a2c5e8f34060c2d2112e18524c))
* **sponsorship:** recognise the previous ownership format when admitting a retry ([#1284](https://github.com/solana-foundation/solana-developer-platform/pull/1284)) ([74290c0](https://github.com/solana-foundation/solana-developer-platform/commit/74290c0b85afcd116090c0024b3f1087d1bab791))
* **cron:** log every underlying cause of a failed reconciliation tick ([#1281](https://github.com/solana-foundation/solana-developer-platform/pull/1281)) ([a2a8484](https://github.com/solana-foundation/solana-developer-platform/commit/a2a84840107908bd7d09435bd0f2a6b7a5815022))
* **sponsorship:** close budget bypass, phantom charge, and double-count in admission ([#1280](https://github.com/solana-foundation/solana-developer-platform/pull/1280)) ([698bba5](https://github.com/solana-foundation/solana-developer-platform/commit/698bba58b37d3b307d7befe4d949a7d40ed9d012))
* **i18n:** recover stalled translation sync ([#1273](https://github.com/solana-foundation/solana-developer-platform/pull/1273)) ([a146175](https://github.com/solana-foundation/solana-developer-platform/commit/a14617582b5febc84f0e6aa66e8e7503ccd9398d))
* **api:** HOO-1004 isolate custody wallets and configuration by tenant (HOO-1004) ([#1246](https://github.com/solana-foundation/solana-developer-platform/pull/1246)) ([969e360](https://github.com/solana-foundation/solana-developer-platform/commit/969e360d0062b3f32f084dc11cd37203f802a0be))
* **earn:** list and store Solana-hosted vaults only ([#1265](https://github.com/solana-foundation/solana-developer-platform/pull/1265)) ([c6e2352](https://github.com/solana-foundation/solana-developer-platform/commit/c6e2352799361dce92fca3d2d866875ba8ab13cc))
* **sdp-web:** make clerk colorMuted opaque to stop modal navbar bleed-through ([#1257](https://github.com/solana-foundation/solana-developer-platform/pull/1257)) ([132e1d2](https://github.com/solana-foundation/solana-developer-platform/commit/132e1d2202474e0a7ca3b99cb1eb8fd56f665a3b))
* HOO-1010 Deepsec: enforce fail-closed limits on metered dashboard proxies ([#1215](https://github.com/solana-foundation/solana-developer-platform/pull/1215)) ([14ca057](https://github.com/solana-foundation/solana-developer-platform/commit/14ca057a9841cd97e6901a377981fdbf5858df2a))

### Maintenance

* remove Hacktron review configuration ([#1294](https://github.com/solana-foundation/solana-developer-platform/pull/1294)) ([7b672bf](https://github.com/solana-foundation/solana-developer-platform/commit/7b672bfd524e95fa83082f685d3d3bdb74760aed))
* promote sdp-api and sdp-web to prod on release publish ([#1248](https://github.com/solana-foundation/solana-developer-platform/pull/1248)) ([a655234](https://github.com/solana-foundation/solana-developer-platform/commit/a6552341e1435512bd1092736f4016ca8bc40ef5))

### Other Changes

* Sort Earn programs newest first ([#1270](https://github.com/solana-foundation/solana-developer-platform/pull/1270)) ([e1fc10d](https://github.com/solana-foundation/solana-developer-platform/commit/e1fc10d72ab6d36cc8f9ee7d770d2261dc5f0827))

## [0.59.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.58.0...v0.59.0) (2026-08-12)

### Features

* Runtime env connection ([#1238](https://github.com/solana-foundation/solana-developer-platform/pull/1238)) ([00ece43](https://github.com/solana-foundation/solana-developer-platform/commit/00ece43737094178734ab414dd7e3d41a419e498))
* **policy:** drop legacy payment_wallet_policies and cut over to control profiles (PRO-1617) ([#1232](https://github.com/solana-foundation/solana-developer-platform/pull/1232)) ([65bb807](https://github.com/solana-foundation/solana-developer-platform/commit/65bb807fd2bce9ee8055442e77b6046a51df9010))
* **earn:** single-vault V1 — one allocation entry per token group (PRO-1667) ([#1243](https://github.com/solana-foundation/solana-developer-platform/pull/1243)) ([b4b3478](https://github.com/solana-foundation/solana-developer-platform/commit/b4b3478b455942593443fe9edb3f8da262be571a))
* **earn:** withdrawal ledger + live-only positions — ledger vs live decided (PRO-1628) ([#1239](https://github.com/solana-foundation/solana-developer-platform/pull/1239)) ([025c7ac](https://github.com/solana-foundation/solana-developer-platform/commit/025c7acf4e44a8e6a12bcf13b495fce80ea04112))
* **helius:** add helius rings feature entry ([#1234](https://github.com/solana-foundation/solana-developer-platform/pull/1234)) ([9b287d3](https://github.com/solana-foundation/solana-developer-platform/commit/9b287d3bb1ac082d3c1c464ecbc075e47c237e9c))

## [0.58.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.57.0...v0.58.0) (2026-08-11)

### Features

* **sdp-web:** general improvements on ux ([#1221](https://github.com/solana-foundation/solana-developer-platform/pull/1221)) ([9aa7e46](https://github.com/solana-foundation/solana-developer-platform/commit/9aa7e46d73d7cbd0128f913cfc050d3e7200686a))
* **sdp-api:** run the gated Earn catalogue sync in the managed Cloud Run job (PRO-1655) ([#1211](https://github.com/solana-foundation/solana-developer-platform/pull/1211)) ([10e80a7](https://github.com/solana-foundation/solana-developer-platform/commit/10e80a7c2b23e189b59b16e6ad8ec87f06652428))
* **sdp-api:** gate ramps, transfer batches, issuance, and signer-check through policyGate (PRO-1657) ([#1209](https://github.com/solana-foundation/solana-developer-platform/pull/1209)) ([a7c9f0d](https://github.com/solana-foundation/solana-developer-platform/commit/a7c9f0d89a418de551120f7597e5848eecdde447))
* **sdp-api:** resolve session environment from the selected project (PRO-1641) ([#1204](https://github.com/solana-foundation/solana-developer-platform/pull/1204)) ([83001e8](https://github.com/solana-foundation/solana-developer-platform/commit/83001e88dc8548aec8f1aa6c4dc705ff9447bb40))
* support multiple Privy connections ([#1148](https://github.com/solana-foundation/solana-developer-platform/pull/1148)) ([debe33a](https://github.com/solana-foundation/solana-developer-platform/commit/debe33af2d5eb912689d2c9606af000d1593ee8e))

### Bug Fixes

* **api:** allow tenant callers to mutate counterparty provider data ([#1235](https://github.com/solana-foundation/solana-developer-platform/pull/1235)) ([8748ed7](https://github.com/solana-foundation/solana-developer-platform/commit/8748ed712ba758f5c0a402910f926900cb526e2b))

### Maintenance

* **deps:** bump the actions group across 1 directory with 3 updates ([#1205](https://github.com/solana-foundation/solana-developer-platform/pull/1205)) ([83883d9](https://github.com/solana-foundation/solana-developer-platform/commit/83883d9bbb86c6be40e09a77282f4f124f6eb6ca))
* **deps:** bump pino from 9.14.0 to 10.3.1 ([#1192](https://github.com/solana-foundation/solana-developer-platform/pull/1192)) ([913097d](https://github.com/solana-foundation/solana-developer-platform/commit/913097dcf1e636125fc4e13a86beb6eb33a65258))
* pin direct dependency versions ([#1225](https://github.com/solana-foundation/solana-developer-platform/pull/1225)) ([6309ad6](https://github.com/solana-foundation/solana-developer-platform/commit/6309ad67c7ca550a343f190ff0e8e2cdaa152c52))
* pin nanoid version ([#1223](https://github.com/solana-foundation/solana-developer-platform/pull/1223)) ([39b3e28](https://github.com/solana-foundation/solana-developer-platform/commit/39b3e289aa7dc8d523184f9f2e285e414e89d2e5))
* **deps:** bump nanoid from 5.1.11 to 6.0.0 ([#1191](https://github.com/solana-foundation/solana-developer-platform/pull/1191)) ([49dd02d](https://github.com/solana-foundation/solana-developer-platform/commit/49dd02de431d5116773d56760ace85289b19a097))
* **deps:** bump the solana group with 15 updates ([#1187](https://github.com/solana-foundation/solana-developer-platform/pull/1187)) ([40d651f](https://github.com/solana-foundation/solana-developer-platform/commit/40d651fbab72c3863d15d7755ca6227891d965a5))
* **deps-dev:** bump @types/node from 25.9.2 to 26.1.2 ([#1189](https://github.com/solana-foundation/solana-developer-platform/pull/1189)) ([0982541](https://github.com/solana-foundation/solana-developer-platform/commit/0982541569bf72308edb7fc33d1aa5afe231a748))
* **deps:** bump ioredis from 5.11.1 to 6.0.0 ([#1190](https://github.com/solana-foundation/solana-developer-platform/pull/1190)) ([6d0b8e1](https://github.com/solana-foundation/solana-developer-platform/commit/6d0b8e14843181c1d354d0fbc856b59930d09ddf))
* remove AlphaLedger tokenization engine code and feature flag ([#1203](https://github.com/solana-foundation/solana-developer-platform/pull/1203)) ([3eba05e](https://github.com/solana-foundation/solana-developer-platform/commit/3eba05e571c915ef4f80f7f478cc6b17e6eb068e))

## [0.57.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.56.0...v0.57.0) (2026-08-10)

### Features

* **sdp-api:** shared policyGate middleware with zero-write dry-run, piloted on transfers (PRO-1657) ([#1186](https://github.com/solana-foundation/solana-developer-platform/pull/1186)) ([8ca8d7a](https://github.com/solana-foundation/solana-developer-platform/commit/8ca8d7a61ced1efd0d9e180f12f8e75c583157bb))
* **payments:** resolve issued-token images and record mints on transfer rows ([#1139](https://github.com/solana-foundation/solana-developer-platform/pull/1139)) ([696adf8](https://github.com/solana-foundation/solana-developer-platform/commit/696adf882cb9e303cea6725017285ef860e1cf35))
* **earn:** inventory Ground catalogue coverage vs the V1 RWA promise ([#1137](https://github.com/solana-foundation/solana-developer-platform/pull/1137)) ([5d55290](https://github.com/solana-foundation/solana-developer-platform/commit/5d55290a89832c1dc1a58d4fb01c71d12b79b5f2))

### Bug Fixes

* **release:** ignore misclassified breaking footer ([aaf99ab](https://github.com/solana-foundation/solana-developer-platform/commit/aaf99ab41e86b10d82191d30adaef237a20a57bc))
* **api:** enforce recurring settlement integrity ([#1084](https://github.com/solana-foundation/solana-developer-platform/pull/1084)) ([c3485d8](https://github.com/solana-foundation/solana-developer-platform/commit/c3485d8c035d57cbd58c4058e2f4203369441459))
* **sdp-api:** bootstrap audit-ledger checkpoint when the external key is absent ([#1183](https://github.com/solana-foundation/solana-developer-platform/pull/1183)) ([dbbf525](https://github.com/solana-foundation/solana-developer-platform/commit/dbbf5257fa3389d172188cf0ef696c81c5abed22))
* **sdp-api:** normalize API-key wallet-policy bindings onto custody_wallet_id (PRO-1658) ([#1181](https://github.com/solana-foundation/solana-developer-platform/pull/1181)) ([e464e4f](https://github.com/solana-foundation/solana-developer-platform/commit/e464e4fbe06027bc330160f9cc980d44692b4677))

### Maintenance

* **sdp-api:** split payments route tests and parallelize the unit suite ([#1201](https://github.com/solana-foundation/solana-developer-platform/pull/1201)) ([4d972c7](https://github.com/solana-foundation/solana-developer-platform/commit/4d972c7b117aa20a8adee116bf02bed14b3a7d6e))
* **deps-dev:** bump @asteasolutions/zod-to-openapi from 8.5.0 to 9.1.0 ([17d7210](https://github.com/solana-foundation/solana-developer-platform/commit/17d72101589d75fe2877af1cda8e796aa6c59e93))
* **deps:** bump nanoid from 5.1.11 to 5.1.16 ([2798a80](https://github.com/solana-foundation/solana-developer-platform/commit/2798a8036181aec7eca56da3a994fbabefa2a3ce))
* **deps:** bump the minor-patch group with 47 updates ([611bd60](https://github.com/solana-foundation/solana-developer-platform/commit/611bd604e32b0c2d54eb4e00bd2db41279bc2445))

## [0.56.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.55.0...v0.56.0) (2026-08-07)

### Features

* **policy:** revision message placeholder, history revalidation, secondary wallet actions ([#1168](https://github.com/solana-foundation/solana-developer-platform/pull/1168)) ([b0d2fc3](https://github.com/solana-foundation/solana-developer-platform/commit/b0d2fc3b91f9c52b0febec9619fa8b6399e9eab5))
* **policy:** store commit messages on wallet policy revisions ([#1156](https://github.com/solana-foundation/solana-developer-platform/pull/1156)) ([95982ba](https://github.com/solana-foundation/solana-developer-platform/commit/95982ba596f8281af8dd475dd029e56e0e276e91))
* **api:** let the dashboard read its custody connections ([#1132](https://github.com/solana-foundation/solana-developer-platform/pull/1132)) ([69ea094](https://github.com/solana-foundation/solana-developer-platform/commit/69ea094dd35b525dcf2b4dda681a134cad385998))
* **web:** give the dashboard an integrations catalog ([#1128](https://github.com/solana-foundation/solana-developer-platform/pull/1128)) ([29b5904](https://github.com/solana-foundation/solana-developer-platform/commit/29b5904620214ac57015e4ead6335c1ca5600865))
* **private-channels:** enable wallet-to-wallet transfers ([#1081](https://github.com/solana-foundation/solana-developer-platform/pull/1081)) ([1dc4921](https://github.com/solana-foundation/solana-developer-platform/commit/1dc4921d254c265aea1a562e7d385af0e682c7ff))
* **spc:** update openapi spec for api playground  prerequisites ([#1108](https://github.com/solana-foundation/solana-developer-platform/pull/1108)) ([04a1037](https://github.com/solana-foundation/solana-developer-platform/commit/04a1037b2eaf2294b01bb0e80440668174883204))
* **private-channels:** redesign the Overview and reorganize navigation ([#1142](https://github.com/solana-foundation/solana-developer-platform/pull/1142)) ([a550bed](https://github.com/solana-foundation/solana-developer-platform/commit/a550bed27b462815688fea250268d63d1114a8e5))
* **private-channels:** resolve event ids to display names ([#1140](https://github.com/solana-foundation/solana-developer-platform/pull/1140)) ([12a7a5a](https://github.com/solana-foundation/solana-developer-platform/commit/12a7a5a445643c46c2dbcf780ef7c69cbeed7cad))
* **web:** give every token holding a page to open ([#1091](https://github.com/solana-foundation/solana-developer-platform/pull/1091)) ([e9bd859](https://github.com/solana-foundation/solana-developer-platform/commit/e9bd859f48e4fd2f411cd2da54f1195f667d77a3))
* **web:** end onboarding by showing what setup created ([#1123](https://github.com/solana-foundation/solana-developer-platform/pull/1123)) ([d97b1c3](https://github.com/solana-foundation/solana-developer-platform/commit/d97b1c339768b9f77ddbaea648cb65a515b02cd0))

### Bug Fixes

* **web:** hold unrouted gated custody providers at not configured ([#1163](https://github.com/solana-foundation/solana-developer-platform/pull/1163)) ([dbd32c2](https://github.com/solana-foundation/solana-developer-platform/commit/dbd32c2625c0c14df0345d138dd497645774f668))
* **web:** register integrations in the More sheet ([#1162](https://github.com/solana-foundation/solana-developer-platform/pull/1162)) ([6e12a29](https://github.com/solana-foundation/solana-developer-platform/commit/6e12a2980c210db2d75a168d52ded02444eedc49))
* **api:** match token filters against every form the ledger stores ([#1113](https://github.com/solana-foundation/solana-developer-platform/pull/1113)) ([1732f0b](https://github.com/solana-foundation/solana-developer-platform/commit/1732f0b5f9646877f13fc62abcb9de89f9abfa5c))
* **web:** stop a new organization landing on $0.00 ([#1089](https://github.com/solana-foundation/solana-developer-platform/pull/1089)) ([cbd92ed](https://github.com/solana-foundation/solana-developer-platform/commit/cbd92eda1fe5d064787fb6625464a8858a7c88f1))
* **web:** say what onboarding can actually promise about providers ([#1093](https://github.com/solana-foundation/solana-developer-platform/pull/1093)) ([0ee73b4](https://github.com/solana-foundation/solana-developer-platform/commit/0ee73b421d6b2682def074d87c9f1b1c1a153707))
* **web:** give members without setup access somewhere to go ([#1092](https://github.com/solana-foundation/solana-developer-platform/pull/1092)) ([eaf3ec4](https://github.com/solana-foundation/solana-developer-platform/commit/eaf3ec43753135c56209ea77faef617392e53b03))
* **security:** make audit ledger tamper-evident ([#1090](https://github.com/solana-foundation/solana-developer-platform/pull/1090)) ([9dc59bd](https://github.com/solana-foundation/solana-developer-platform/commit/9dc59bdb6afbedcebb7e58cba6f71dad347bc705))
* **web:** stop the filter count appearing twice on the transactions toolbar ([#1097](https://github.com/solana-foundation/solana-developer-platform/pull/1097)) ([397cae7](https://github.com/solana-foundation/solana-developer-platform/commit/397cae714b840c59423654625bafe534287f4459))
* **policy:** execute approved wallet operations ([#1096](https://github.com/solana-foundation/solana-developer-platform/pull/1096)) ([781e229](https://github.com/solana-foundation/solana-developer-platform/commit/781e229df314e78ff9f4f11e629b7bca8fa174c7))
* **web:** show token symbols in the transactions asset filter ([#1114](https://github.com/solana-foundation/solana-developer-platform/pull/1114)) ([5436c58](https://github.com/solana-foundation/solana-developer-platform/commit/5436c58e37ddc68bcf63b41974d80e6cf925f7fd))

### Maintenance

* **auth:** forward the Clerk session token instead of minting a JWT template token ([#1147](https://github.com/solana-foundation/solana-developer-platform/pull/1147)) ([32e9a97](https://github.com/solana-foundation/solana-developer-platform/commit/32e9a9754e03460d007b61fef2e6ff70485f9153))

## [0.55.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.54.0...v0.55.0) (2026-08-06)

### Features

* HOO-1019 Add custody connection runtime targets ([#1122](https://github.com/solana-foundation/solana-developer-platform/pull/1122)) ([be4fc6d](https://github.com/solana-foundation/solana-developer-platform/commit/be4fc6de7319f23871de6509d140dcc673da4138))
* **earn:** resolve Ground's withdrawal-approval gap and drop un-routable USDT surfaces ([#1134](https://github.com/solana-foundation/solana-developer-platform/pull/1134)) ([96e394b](https://github.com/solana-foundation/solana-developer-platform/commit/96e394b1387a6d08248887b885bc957d899b277d))
* **private-channels:** add authorized event feeds and details ([#1119](https://github.com/solana-foundation/solana-developer-platform/pull/1119)) ([6d798f8](https://github.com/solana-foundation/solana-developer-platform/commit/6d798f86d9642161b280966a46354281fc02ee57))
* **api:** report what custody setup an organization actually has ([#1121](https://github.com/solana-foundation/solana-developer-platform/pull/1121)) ([161b4c0](https://github.com/solana-foundation/solana-developer-platform/commit/161b4c046ecffcccd58445b5536e38d6dc4130d8))
* **earn:** rebuild the deposit flow around one strategy, no curator step ([#1110](https://github.com/solana-foundation/solana-developer-platform/pull/1110)) ([898b1df](https://github.com/solana-foundation/solana-developer-platform/commit/898b1dfa475468030f3f0517985c06cfd738ee1e))
* **web:** show every custody provider and what can be done about it ([#1120](https://github.com/solana-foundation/solana-developer-platform/pull/1120)) ([e2ce275](https://github.com/solana-foundation/solana-developer-platform/commit/e2ce275219fd50d5f52bee46395fe420f5363efa))
* **i18n:** add complete Latin American Spanish (es) UI translation catalogs ([#1047](https://github.com/solana-foundation/solana-developer-platform/pull/1047)) ([704275a](https://github.com/solana-foundation/solana-developer-platform/commit/704275a15fec637c56c19c6dc732e4ae4ff3d3fc))
* **web:** rework policy audit detail and surface wallet-control actions ([#1115](https://github.com/solana-foundation/solana-developer-platform/pull/1115)) ([c79e58f](https://github.com/solana-foundation/solana-developer-platform/commit/c79e58f75783bcd227520828369c5b9d9f395bbb))
* **web:** polish recurring payment create flow ([#1111](https://github.com/solana-foundation/solana-developer-platform/pull/1111)) ([64235fa](https://github.com/solana-foundation/solana-developer-platform/commit/64235fa58c6822473b44e3ef13b9521609fce153))

### Bug Fixes

* **web:** let workspace list cards grow so paginated tables scroll ([#1127](https://github.com/solana-foundation/solana-developer-platform/pull/1127)) ([0657632](https://github.com/solana-foundation/solana-developer-platform/commit/0657632c165d8bc14f187d45ae3db36ab43bd2c2))
* **web:** align wallet card skeleton button margin and update policy e2e flow ([#1117](https://github.com/solana-foundation/solana-developer-platform/pull/1117)) ([43bf5cb](https://github.com/solana-foundation/solana-developer-platform/commit/43bf5cb5fda2b807e766de243214d835947e1254))

### Maintenance

* **web:** track the recurring loader's grow classes ([#1130](https://github.com/solana-foundation/solana-developer-platform/pull/1130)) ([bb10ebe](https://github.com/solana-foundation/solana-developer-platform/commit/bb10ebea4427239f9fc0d40e5c63c3df90ccda9f))

## [0.54.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.53.0...v0.54.0) (2026-08-04)

### Features

* **web:** rebuild date pickers on the shadcn calendar and revamp the policy audit list ([#1101](https://github.com/solana-foundation/solana-developer-platform/pull/1101)) ([b65e884](https://github.com/solana-foundation/solana-developer-platform/commit/b65e8844688cc2d4ba8a7ca4cf9cd09c5240fc48))
* **earn:** Solana Earn module with live Ground provider (SDP Markets V1) ([#831](https://github.com/solana-foundation/solana-developer-platform/pull/831)) ([bdb6349](https://github.com/solana-foundation/solana-developer-platform/commit/bdb634917460145aaa05978def8fbaaf79f0e4bc))
* **i18n:** add complete Brazilian Portuguese (pt) UI translation catalogs ([#1046](https://github.com/solana-foundation/solana-developer-platform/pull/1046)) ([97e6697](https://github.com/solana-foundation/solana-developer-platform/commit/97e6697261a53c656c56e8596a3e89c9cbcba81a))
* **sdp-web:** add csv export to dashboard ([#962](https://github.com/solana-foundation/solana-developer-platform/pull/962)) ([ab3e095](https://github.com/solana-foundation/solana-developer-platform/commit/ab3e0955d67b0b443045b8f9546c6dd2cee0ef69))
* asset management header v2 ([#1042](https://github.com/solana-foundation/solana-developer-platform/pull/1042)) ([e01930e](https://github.com/solana-foundation/solana-developer-platform/commit/e01930eb2baed04eaf1b6a5d245375ee24a1d455))
* **private-channels:** drive tokens from WELL_KNOWN_TOKENS ([#1065](https://github.com/solana-foundation/solana-developer-platform/pull/1065)) ([04f585e](https://github.com/solana-foundation/solana-developer-platform/commit/04f585e518d57a2216b1b4a40454ee84cb03fbe0))
* **spc:** add user role to members list, remove name ([#1041](https://github.com/solana-foundation/solana-developer-platform/pull/1041)) ([78f7930](https://github.com/solana-foundation/solana-developer-platform/commit/78f7930c136ceb4544407e2d94e6e875a6043573))
* **web:** rebuild the home page around one number ([#1004](https://github.com/solana-foundation/solana-developer-platform/pull/1004)) ([21b0253](https://github.com/solana-foundation/solana-developer-platform/commit/21b0253b83d41b242c6177a8c793e1aa5aedd398))
* **i18n:** add per-locale translation context ([#1074](https://github.com/solana-foundation/solana-developer-platform/pull/1074)) ([1ec2837](https://github.com/solana-foundation/solana-developer-platform/commit/1ec283769f235b64cb0dcd323ecfac6b2eb244f1))
* **sdp-web:** open policy revision history in a drawer ([#1071](https://github.com/solana-foundation/solana-developer-platform/pull/1071)) ([3c44fa9](https://github.com/solana-foundation/solana-developer-platform/commit/3c44fa9530950986c4f47dbea263bc72bf5afb0d))
* HOO-770 Check Privy connection and provision wallet ([#1040](https://github.com/solana-foundation/solana-developer-platform/pull/1040)) ([f0e6dff](https://github.com/solana-foundation/solana-developer-platform/commit/f0e6dff23cdc11d19ffb289966301df4fe799519))

### Bug Fixes

* **earn:** seed one portfolio wallet per org and stop chain labels leaking ([#1106](https://github.com/solana-foundation/solana-developer-platform/pull/1106)) ([4df7c0d](https://github.com/solana-foundation/solana-developer-platform/commit/4df7c0d9b86a9db7de3dae9180e881cf676a6172))
* **payments:** verify and serialize ramp settlement events ([#1085](https://github.com/solana-foundation/solana-developer-platform/pull/1085)) ([45fd40c](https://github.com/solana-foundation/solana-developer-platform/commit/45fd40c2937c08c388a6d3e8621af5ecb1bd07b2))
* **security:** close product alert backlog ([#1086](https://github.com/solana-foundation/solana-developer-platform/pull/1086)) ([5336fc1](https://github.com/solana-foundation/solana-developer-platform/commit/5336fc11e1a93583e9ea207c6c7f2d6211018083))
* skeleton route ([#1079](https://github.com/solana-foundation/solana-developer-platform/pull/1079)) ([bba2297](https://github.com/solana-foundation/solana-developer-platform/commit/bba2297ca6e584846b383e515eaa79eb28eda758))

### Documentation

* **web:** correct sdp-web README tech stack and source paths ([#1063](https://github.com/solana-foundation/solana-developer-platform/pull/1063)) ([dda331d](https://github.com/solana-foundation/solana-developer-platform/commit/dda331dab7c36f70ba57f45e854e6220ff430978))
* correct public API endpoint URL in @sdp/types README ([#1062](https://github.com/solana-foundation/solana-developer-platform/pull/1062)) ([430788e](https://github.com/solana-foundation/solana-developer-platform/commit/430788ea28dda06b7b7859651ead3416e9663793))

### Maintenance

* **api:** prove value-moving authorization and replay safety ([#1087](https://github.com/solana-foundation/solana-developer-platform/pull/1087)) ([a5894f8](https://github.com/solana-foundation/solana-developer-platform/commit/a5894f8479d1d0bd8bf6a957db40a7a8392a995f))
* **deps:** bump hono from 4.12.29 to 4.12.34 ([#1068](https://github.com/solana-foundation/solana-developer-platform/pull/1068)) ([246a9fc](https://github.com/solana-foundation/solana-developer-platform/commit/246a9fca52f5d85964e4817220a1938a215f3fdb))

## [0.53.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.52.0...v0.53.0) (2026-08-04)

### Features

* **sdp-web:** move token/RPC actions off the playground proxy ([#1064](https://github.com/solana-foundation/solana-developer-platform/pull/1064)) ([ce25f00](https://github.com/solana-foundation/solana-developer-platform/commit/ce25f0043184f1a69f43c3f247444901e175ca7d))
* **sdp-api:** add the Dry-Run request header (PRO-1618) ([#1050](https://github.com/solana-foundation/solana-developer-platform/pull/1050)) ([dc13fab](https://github.com/solana-foundation/solana-developer-platform/commit/dc13faba875ef08c79be136ff0b795ce92f075e5))
* use turbopack instead of webpack ([#1043](https://github.com/solana-foundation/solana-developer-platform/pull/1043)) ([ef57340](https://github.com/solana-foundation/solana-developer-platform/commit/ef573405213bfc569707ba1d70ce06adf36ddb33))
* **sdp-web:** PART 1 stepped tokenization-engine chooser in the deploy modal ([#1039](https://github.com/solana-foundation/solana-developer-platform/pull/1039)) ([20d7832](https://github.com/solana-foundation/solana-developer-platform/commit/20d783239447139fef559e679c5e5d3a686edb9d))
* support solana-private-channels ([#970](https://github.com/solana-foundation/solana-developer-platform/pull/970)) ([90520ef](https://github.com/solana-foundation/solana-developer-platform/commit/90520ef093b16c24081c94dec60c49532da7011e))
* **sdp-web:** vercel flag standardization ([#1035](https://github.com/solana-foundation/solana-developer-platform/pull/1035)) ([186bf21](https://github.com/solana-foundation/solana-developer-platform/commit/186bf215337a64c365aa892171fc0994f2472a8a))
* **web:** sync API playground with public OpenAPI ([#936](https://github.com/solana-foundation/solana-developer-platform/pull/936)) ([4ca03ca](https://github.com/solana-foundation/solana-developer-platform/commit/4ca03cadce86f92cd78990614ec6efa4baa69b5b))

### Bug Fixes

* **i18n:** stop translation sync after Eve result ([#814](https://github.com/solana-foundation/solana-developer-platform/pull/814)) ([3555894](https://github.com/solana-foundation/solana-developer-platform/commit/3555894cd77d2de5ad00952c677a016245b7be66))
* **i18n:** sign automated translation commits ([#1066](https://github.com/solana-foundation/solana-developer-platform/pull/1066)) ([10b672c](https://github.com/solana-foundation/solana-developer-platform/commit/10b672ca46b6aa62fa0ff68a655001ffa1b74ef2))
* **api:** enforce scoped Kora sponsorship quotas ([#1030](https://github.com/solana-foundation/solana-developer-platform/pull/1030)) ([3f74b78](https://github.com/solana-foundation/solana-developer-platform/commit/3f74b78ad191a3501a85d5276aa2b54f4ba9a5d5))
* **api:** enforce tenant-scoped data access ([#1032](https://github.com/solana-foundation/solana-developer-platform/pull/1032)) ([66ec82f](https://github.com/solana-foundation/solana-developer-platform/commit/66ec82f5fdc6a61b5985e16ab14ee698a82dbad7))
* **ci:** stabilize Surfpool RPC setup ([#1051](https://github.com/solana-foundation/solana-developer-platform/pull/1051)) ([3d52590](https://github.com/solana-foundation/solana-developer-platform/commit/3d5259017b80f63b1005e9a43a2f514d89df8c88))
* **deps:** remediate 32 runtime Dependabot alerts ([#1031](https://github.com/solana-foundation/solana-developer-platform/pull/1031)) ([a22bc15](https://github.com/solana-foundation/solana-developer-platform/commit/a22bc15fd98b411c298837d8ce3330b0dc474f84))

### Refactors

* **policy:** extract the wallet/policy engine into @sdp/policy ([#1058](https://github.com/solana-foundation/solana-developer-platform/pull/1058)) ([d923dc8](https://github.com/solana-foundation/solana-developer-platform/commit/d923dc8cb9a25b425e95d2fa67ecc1873a483953))

### Maintenance

* **deps:** bump the actions group with 2 updates ([#1057](https://github.com/solana-foundation/solana-developer-platform/pull/1057)) ([f222d54](https://github.com/solana-foundation/solana-developer-platform/commit/f222d544d55fda7a419ac21d38937681f5a17dfd))

## [0.52.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.51.0...v0.52.0) (2026-07-31)

### Features

* **sdp-web:** standardize policy layout ([#1013](https://github.com/solana-foundation/solana-developer-platform/pull/1013)) ([ef26f40](https://github.com/solana-foundation/solana-developer-platform/commit/ef26f40403da18b3d2e4980750fd36cf56d051da))

### Bug Fixes

* **sdp-web:** repair policy search and table responsiveness ([#1027](https://github.com/solana-foundation/solana-developer-platform/pull/1027)) ([6dd9581](https://github.com/solana-foundation/solana-developer-platform/commit/6dd958112909ce8b9f825989c53fb35dc63b3990))
* **i18n:** improve French translation quality and automation context ([#1022](https://github.com/solana-foundation/solana-developer-platform/pull/1022)) ([32b4d7d](https://github.com/solana-foundation/solana-developer-platform/commit/32b4d7d2d150108279fd758a9de2ad79077e6f17))

### Maintenance

* **deps:** bump the actions group across 1 directory with 2 updates ([#955](https://github.com/solana-foundation/solana-developer-platform/pull/955)) ([e738a57](https://github.com/solana-foundation/solana-developer-platform/commit/e738a5759ae92f3e05d95a5055a149a958efe635))

## [0.51.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.50.1...v0.51.0) (2026-07-31)

### Features

* **web:** replace the mobile drawer with a bottom bar and More sheet ([#1008](https://github.com/solana-foundation/solana-developer-platform/pull/1008)) ([eeea224](https://github.com/solana-foundation/solana-developer-platform/commit/eeea2246e8e7d7b90f6db0f6623564a2b8cd45eb))
* **sdp-web:** standardize header and tabbed headers title ([#1006](https://github.com/solana-foundation/solana-developer-platform/pull/1006)) ([9c9ad77](https://github.com/solana-foundation/solana-developer-platform/commit/9c9ad7759e6af2138c399ad81cead39c1ae5b497))
* **api:** structured JSON logging for sdp-api + noConsole gate ([#993](https://github.com/solana-foundation/solana-developer-platform/pull/993)) ([ed427f1](https://github.com/solana-foundation/solana-developer-platform/commit/ed427f1106dd1abbd768403663da22723fa2aac0))

### Bug Fixes

* show a real email in the member directory, and name the row when there isn't one ([#999](https://github.com/solana-foundation/solana-developer-platform/pull/999)) ([dc51fa4](https://github.com/solana-foundation/solana-developer-platform/commit/dc51fa44b7d75987c176e6d1330252747d400130))
* **web:** say which policy rule denied a wallet action ([#1011](https://github.com/solana-foundation/solana-developer-platform/pull/1011)) ([953147d](https://github.com/solana-foundation/solana-developer-platform/commit/953147da34daba4c8d5b3b6756d65aa9353442e5))
* **web:** show a new payment request's details without reopening it ([#1001](https://github.com/solana-foundation/solana-developer-platform/pull/1001)) ([b1999cb](https://github.com/solana-foundation/solana-developer-platform/commit/b1999cb4c30a70d56c0ce76771fd9c23046af06d))
* **web:** stop selected-card focus rings offsetting against white in dark mode ([#1002](https://github.com/solana-foundation/solana-developer-platform/pull/1002)) ([4482c9c](https://github.com/solana-foundation/solana-developer-platform/commit/4482c9cf8d97dfa59bcbe8c3a1dc29b43a72a8c6))
* **web:** point custody explorer links at the active cluster ([#998](https://github.com/solana-foundation/solana-developer-platform/pull/998)) ([7245f55](https://github.com/solana-foundation/solana-developer-platform/commit/7245f55e139f5d06e5e4f202ef05398579dcebcd))
* **web:** let settings use its width properly ([#1005](https://github.com/solana-foundation/solana-developer-platform/pull/1005)) ([6f0ae25](https://github.com/solana-foundation/solana-developer-platform/commit/6f0ae25c9ccce46aec8a74c8e5e38d6123e52ade))
* **web:** draw the dashboard shell while the session resolves ([#1010](https://github.com/solana-foundation/solana-developer-platform/pull/1010)) ([2b2bca2](https://github.com/solana-foundation/solana-developer-platform/commit/2b2bca22077f4f8c79b5cdfebfba83d16d3c7395))
* prevent cross-tenant custody wallet binding ([#979](https://github.com/solana-foundation/solana-developer-platform/pull/979)) ([9372354](https://github.com/solana-foundation/solana-developer-platform/commit/93723543270a3ea14406866d171e7959d96b8ccd))

### Performance Improvements

* **web:** stop pages minting a second Clerk token per request ([#1012](https://github.com/solana-foundation/solana-developer-platform/pull/1012)) ([22fc8c0](https://github.com/solana-foundation/solana-developer-platform/commit/22fc8c01b2ea0c0f68ff9f05c3c4522b54adb6a6))

## [0.50.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.50.0...v0.50.1) (2026-07-30)

### Bug Fixes

* **release:** patch npm in runtime images ([#997](https://github.com/solana-foundation/solana-developer-platform/pull/997)) ([4f3ee87](https://github.com/solana-foundation/solana-developer-platform/commit/4f3ee876b153af70e18e8cab0f32cab76e29a0ae))

## [0.50.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.49.1...v0.50.0) (2026-07-29)

### Features

* deploy with wallet for asset profiles ([#994](https://github.com/solana-foundation/solana-developer-platform/pull/994)) ([2062faa](https://github.com/solana-foundation/solana-developer-platform/commit/2062faae438240008c43f9e2e5d00af431628b91))
* **api:** price wallet balances from Jupiter before falling back to Helius ([#978](https://github.com/solana-foundation/solana-developer-platform/pull/978)) ([3cd7ce5](https://github.com/solana-foundation/solana-developer-platform/commit/3cd7ce5e0ba51e529b422919ff0ce12b9726b21c))
* **issuance:** server-driven asset list, shared overview hero, lock supply ([#983](https://github.com/solana-foundation/solana-developer-platform/pull/983)) ([9ef4a20](https://github.com/solana-foundation/solana-developer-platform/commit/9ef4a203ca8ffcdee94fe49a5fc898dc93fd7069))
* **api:** encrypt counterparty PII at rest ([#932](https://github.com/solana-foundation/solana-developer-platform/pull/932)) ([7a74d8c](https://github.com/solana-foundation/solana-developer-platform/commit/7a74d8c0d47d529e6acf75a8819e42cbd0e17b8d))
* **web:** wallet policy authoring rework + allow/blocklist storage fix ([#982](https://github.com/solana-foundation/solana-developer-platform/pull/982)) ([3e81e77](https://github.com/solana-foundation/solana-developer-platform/commit/3e81e770b6ba610e5d9040d8a17142033c779d48))
* **web:** name org-issued tokens across the dashboard ([#974](https://github.com/solana-foundation/solana-developer-platform/pull/974)) ([7bd137c](https://github.com/solana-foundation/solana-developer-platform/commit/7bd137c8eae5ba1cd3ff9185287ec2c40aaa93ef))

### Bug Fixes

* **web:** shallow tab routing in issuance token workspaces ([#971](https://github.com/solana-foundation/solana-developer-platform/pull/971)) ([af4030f](https://github.com/solana-foundation/solana-developer-platform/commit/af4030f97eadadd9a2c9f4a6c04dc809fc7bc4ad))
* **api:** stop unsubstituted Clerk placeholders rendering as the actor ([#976](https://github.com/solana-foundation/solana-developer-platform/pull/976)) ([60a5f66](https://github.com/solana-foundation/solana-developer-platform/commit/60a5f665da955d43e81794bbb9e2e33f4931f0da))
* **web:** guard playground field mapping against prototype pollution ([#926](https://github.com/solana-foundation/solana-developer-platform/pull/926)) ([bfa6fe4](https://github.com/solana-foundation/solana-developer-platform/commit/bfa6fe4ca823f923ba5751628c3956bb5cfd90a7))

### Documentation

* **security:** tighten Hacktron Playground review context ([#987](https://github.com/solana-foundation/solana-developer-platform/pull/987)) ([3ca64ec](https://github.com/solana-foundation/solana-developer-platform/commit/3ca64ec75e0f63cb7b8e68d94f094db1c4b1970d))

## [0.49.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.49.0...v0.49.1) (2026-07-28)

### Bug Fixes

* **api:** ignore and repair Clerk identity emails holding a template placeholder ([#977](https://github.com/solana-foundation/solana-developer-platform/pull/977)) ([af8d64f](https://github.com/solana-foundation/solana-developer-platform/commit/af8d64ffb8d0d58d7424ff5e91ec2cbff15baad6))

## [0.49.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.48.0...v0.49.0) (2026-07-28)

### Features

* **issuance:** AlphaLedger provider scaffold ([#967](https://github.com/solana-foundation/solana-developer-platform/pull/967)) ([23ade96](https://github.com/solana-foundation/solana-developer-platform/commit/23ade964d3b2d6ce77cb6f6f7bfd8eb0f5f600f0))
* HOO-769 Submit stored privy credentials ([#884](https://github.com/solana-foundation/solana-developer-platform/pull/884)) ([52e9ae3](https://github.com/solana-foundation/solana-developer-platform/commit/52e9ae328789eaf9aa5c6e6f93880415e979b599))
* **web:** AlphaLedger integration for tokenization ([#965](https://github.com/solana-foundation/solana-developer-platform/pull/965)) ([42e731e](https://github.com/solana-foundation/solana-developer-platform/commit/42e731edb8cba9528f88dda4fb15fb8f37de8334))
* **members:** members management on the settings page ([#946](https://github.com/solana-foundation/solana-developer-platform/pull/946)) ([e154244](https://github.com/solana-foundation/solana-developer-platform/commit/e154244a3e0d84c73b343b4a65dd0279be1078cd))
* **api:** members pagination, invitation links, revoke, and removal guards ([#945](https://github.com/solana-foundation/solana-developer-platform/pull/945)) ([071fb63](https://github.com/solana-foundation/solana-developer-platform/commit/071fb6384c1e69ea31a77b8c422d397ba042dc58))
* backend for allowlist filters/pagination and transactions filters/pagination ([#934](https://github.com/solana-foundation/solana-developer-platform/pull/934)) ([d944673](https://github.com/solana-foundation/solana-developer-platform/commit/d9446734f72b9bb4f0d48c1df22e5d585c6672b2))
* **payments:** let the transactions table show observed on-chain deposits ([#943](https://github.com/solana-foundation/solana-developer-platform/pull/943)) ([b359673](https://github.com/solana-foundation/solana-developer-platform/commit/b3596734f961711a0b6b7af46040507086447ab6))
* **types:** broaden the well-known token catalogue ([#939](https://github.com/solana-foundation/solana-developer-platform/pull/939)) ([4532cf7](https://github.com/solana-foundation/solana-developer-platform/commit/4532cf751d91a1fe45ea4da361b198868071432e))

### Bug Fixes

* **web:** break sign-in loop for sessions without an active organization ([#969](https://github.com/solana-foundation/solana-developer-platform/pull/969)) ([c62f44c](https://github.com/solana-foundation/solana-developer-platform/commit/c62f44c5d99b254e3cd61870e0c658d930a6edbf))
* **web:** move the colour theme control into settings ([#961](https://github.com/solana-foundation/solana-developer-platform/pull/961)) ([4f92f79](https://github.com/solana-foundation/solana-developer-platform/commit/4f92f791e6dc9686bcc43e3499ec736d0b502c87))

### Maintenance

* **api:** guard batch transfer destination-allowlist enforcement ([#777](https://github.com/solana-foundation/solana-developer-platform/pull/777)) ([9bf8c66](https://github.com/solana-foundation/solana-developer-platform/commit/9bf8c669b0a79ddabdc4d3028bea46a4d923b5ac))

## [0.48.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.47.1...v0.48.0) (2026-07-27)

### Features

* add Nodit RPC provider ([#924](https://github.com/solana-foundation/solana-developer-platform/pull/924)) ([6991a68](https://github.com/solana-foundation/solana-developer-platform/commit/6991a68c725909f6c477a1fb132263533e85a28a))
* **web:** ramp memo as optional wizard step with view-summary modal ([#951](https://github.com/solana-foundation/solana-developer-platform/pull/951)) ([e4b00db](https://github.com/solana-foundation/solana-developer-platform/commit/e4b00db57893074029d24b9a897f70b02b2a7cc8))
* free-form key-value rampsMemo on ramp quote transfers ([#916](https://github.com/solana-foundation/solana-developer-platform/pull/916)) ([5412c72](https://github.com/solana-foundation/solana-developer-platform/commit/5412c72c7169fc43c7de6ef4a07af05b36e9b537))
* **shell:** give sidebar sub-nav items their own icons ([#941](https://github.com/solana-foundation/solana-developer-platform/pull/941)) ([e6eb6cb](https://github.com/solana-foundation/solana-developer-platform/commit/e6eb6cb40c3ef266468db39839d2f66b19a2c391))

### Bug Fixes

* **api:** report the reason Clerk rejected a request ([#944](https://github.com/solana-foundation/solana-developer-platform/pull/944)) ([dc82f0d](https://github.com/solana-foundation/solana-developer-platform/commit/dc82f0dd5b13a5cf62f1c4de1448ad62fb50b1fc))
* **scripts:** strip surrounding quotes when overlaying .env.local ([#937](https://github.com/solana-foundation/solana-developer-platform/pull/937)) ([a58d725](https://github.com/solana-foundation/solana-developer-platform/commit/a58d72588fcc979fccfa265662eb5f75109b8df2))
* **types:** declare USDG under the Token-2022 program ([#938](https://github.com/solana-foundation/solana-developer-platform/pull/938)) ([3bfa878](https://github.com/solana-foundation/solana-developer-platform/commit/3bfa87861a9cd735898eac8ab90935c7b1e64750))
* **api:** harden CORS origin matching against regex bypass ([#925](https://github.com/solana-foundation/solana-developer-platform/pull/925)) ([c2eb344](https://github.com/solana-foundation/solana-developer-platform/commit/c2eb344bc8bd2645fb137b2bdda640bac5521a2f))
* **web:** prevent API key menu layout shift ([#931](https://github.com/solana-foundation/solana-developer-platform/pull/931)) ([610c7b1](https://github.com/solana-foundation/solana-developer-platform/commit/610c7b1d09ad8e43c443e02eda67e36bbaa8a491))
* **payments:** stop the Activity card stretching into dead space ([#918](https://github.com/solana-foundation/solana-developer-platform/pull/918)) ([348e950](https://github.com/solana-foundation/solana-developer-platform/commit/348e95064e2d9e5b2864d87de08e2db4b9542105))
* **shell:** make the sidebar collapse toggle visible and stop rail overflow ([#921](https://github.com/solana-foundation/solana-developer-platform/pull/921)) ([8ef540e](https://github.com/solana-foundation/solana-developer-platform/commit/8ef540e742321383073888765c63efdc24375dd2))
* **settings:** use the design-system Select for the RPC provider field ([#919](https://github.com/solana-foundation/solana-developer-platform/pull/919)) ([807a038](https://github.com/solana-foundation/solana-developer-platform/commit/807a0387a50475c91812ce630340f3054652eff1))
* **payments:** point explorer links at the active cluster ([#917](https://github.com/solana-foundation/solana-developer-platform/pull/917)) ([eb4ba6b](https://github.com/solana-foundation/solana-developer-platform/commit/eb4ba6b7ece1c8647e0f34551830bfa50ad68039))
* **payments:** point explorer links at the active cluster ([#917](https://github.com/solana-foundation/solana-developer-platform/pull/917)) ([bd59e4e](https://github.com/solana-foundation/solana-developer-platform/commit/bd59e4e3faef2f63f9879147f468f1c7817efe0a))
* **playground:** give the un-run Response tab a real empty state ([#922](https://github.com/solana-foundation/solana-developer-platform/pull/922)) ([da3e730](https://github.com/solana-foundation/solana-developer-platform/commit/da3e73089ca486e3119487353664674c8bb2f5d0))

### Maintenance

* **api:** remove dead sessions KV store ([#915](https://github.com/solana-foundation/solana-developer-platform/pull/915)) ([c9e6e67](https://github.com/solana-foundation/solana-developer-platform/commit/c9e6e674a2ea990bcccec9180329868550bc937b))

## [0.47.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.47.0...v0.47.1) (2026-07-24)

### Bug Fixes

* **api:** revoke stale organization sessions ([#896](https://github.com/solana-foundation/solana-developer-platform/pull/896)) ([cbcb084](https://github.com/solana-foundation/solana-developer-platform/commit/cbcb084ae90612c8769defa4033705f5e140f891))
* **custody:** trust only server provider endpoints ([#902](https://github.com/solana-foundation/solana-developer-platform/pull/902)) ([d00495c](https://github.com/solana-foundation/solana-developer-platform/commit/d00495cefbe0c1d95048a220ef425714a37e9b8d))
* **security:** isolate playground API keys by project ([#901](https://github.com/solana-foundation/solana-developer-platform/pull/901)) ([9955824](https://github.com/solana-foundation/solana-developer-platform/commit/995582428cd6c3d648f38fd8d3a45ef9370f0eb7))
* **api:** authorize all MagicBlock custody signers ([#898](https://github.com/solana-foundation/solana-developer-platform/pull/898)) ([0ab0fb5](https://github.com/solana-foundation/solana-developer-platform/commit/0ab0fb54b3812b7b4784f650a728c4401513f99a))

## [0.47.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.46.4...v0.47.0) (2026-07-24)

### Features

* issuance ui improvements and compliance tab gating ([#903](https://github.com/solana-foundation/solana-developer-platform/pull/903)) ([469400b](https://github.com/solana-foundation/solana-developer-platform/commit/469400b0e561a718108f3412bb899f1b9d55674b))
* **web:** move product rollouts to Vercel Flags ([#894](https://github.com/solana-foundation/solana-developer-platform/pull/894)) ([3c578f1](https://github.com/solana-foundation/solana-developer-platform/commit/3c578f1a8d31937845722d89e9aea2ea3a4d7484))

### Bug Fixes

* **api:** enforce API key rotation deadlines ([#897](https://github.com/solana-foundation/solana-developer-platform/pull/897)) ([6a1130b](https://github.com/solana-foundation/solana-developer-platform/commit/6a1130ba4ff2db87ee20d5ee4668e8a17b920911))
* **api:** enforce API key project isolation ([#899](https://github.com/solana-foundation/solana-developer-platform/pull/899)) ([eebea25](https://github.com/solana-foundation/solana-developer-platform/commit/eebea25eb9156518035ab6c473d3b650f41946ae))
* **api:** enforce API key IP allowlists ([#895](https://github.com/solana-foundation/solana-developer-platform/pull/895)) ([fee986b](https://github.com/solana-foundation/solana-developer-platform/commit/fee986ba1b25adea9b28df232042ffdaff9dac9a))
* **web:** clarify onboarding choices can change ([#905](https://github.com/solana-foundation/solana-developer-platform/pull/905)) ([c9d753c](https://github.com/solana-foundation/solana-developer-platform/commit/c9d753cf8d133eb62e18fc456462d635b22f1b69))

## [0.46.4](https://github.com/solana-foundation/solana-developer-platform/compare/v0.46.3...v0.46.4) (2026-07-23)

### Refactors

* **approvals:** design-system filters and date-range presets ([#886](https://github.com/solana-foundation/solana-developer-platform/pull/886)) ([6b5c525](https://github.com/solana-foundation/solana-developer-platform/commit/6b5c52568156fe1571e899d3fd155fcf23adebdd))

## [0.46.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.46.2...v0.46.3) (2026-07-23)

### Bug Fixes

* **ci:** probe private Cloud Run candidate safely ([#891](https://github.com/solana-foundation/solana-developer-platform/pull/891)) ([fff1eee](https://github.com/solana-foundation/solana-developer-platform/commit/fff1eeee14f687c4234f7a310f05da221faf5e7d))

## [0.46.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.46.1...v0.46.2) (2026-07-23)

### Bug Fixes

* **policies:** stabilize search input and polish controls layout ([#885](https://github.com/solana-foundation/solana-developer-platform/pull/885)) ([4d659b1](https://github.com/solana-foundation/solana-developer-platform/commit/4d659b16cba4230afa07bd07169075d2bf87bcef))

### Other Changes

* Backfill existing organizations as enterprise approved ([#888](https://github.com/solana-foundation/solana-developer-platform/pull/888)) ([cb7ef8a](https://github.com/solana-foundation/solana-developer-platform/commit/cb7ef8a89e135c3538d427511a04b9e801e269f3))

## [0.46.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.46.0...v0.46.1) (2026-07-23)

### Bug Fixes

* **api:** enforce per-key rate limit tiers after auth ([#855](https://github.com/solana-foundation/solana-developer-platform/pull/855)) ([a7890f8](https://github.com/solana-foundation/solana-developer-platform/commit/a7890f8fee3a6cca611168b4330fdfc505f808a4))

### Maintenance

* **deps:** bump next from 16.2.7 to 16.2.11 ([#872](https://github.com/solana-foundation/solana-developer-platform/pull/872)) ([5dfdb6b](https://github.com/solana-foundation/solana-developer-platform/commit/5dfdb6bb1946130ad8709aa2a97a51088df34710))

## [0.46.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.45.0...v0.46.0) (2026-07-23)

### Features

* updates on issuance workspace and asset management UI ([#874](https://github.com/solana-foundation/solana-developer-platform/pull/874)) ([4163068](https://github.com/solana-foundation/solana-developer-platform/commit/4163068e03241f58f33320b505a022508300ae5b))
* add the debug panel to local dev ([#875](https://github.com/solana-foundation/solana-developer-platform/pull/875)) ([6bcb1d1](https://github.com/solana-foundation/solana-developer-platform/commit/6bcb1d1b8085c73b564e4f2d40da483e01a75b39))

### Performance Improvements

* async confirmation + parallel chunks for transfer batches ([#878](https://github.com/solana-foundation/solana-developer-platform/pull/878)) ([0442373](https://github.com/solana-foundation/solana-developer-platform/commit/0442373fd23538c8f7f5752c9141a3ce871a34d6))

### Refactors

* **kv:** inline the single-runtime KV factory into kv-redis ([#880](https://github.com/solana-foundation/solana-developer-platform/pull/880)) ([4ed7455](https://github.com/solana-foundation/solana-developer-platform/commit/4ed74553b1048149363a40edf2a3487923ec9c51))

## [0.45.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.44.0...v0.45.0) (2026-07-23)

### Features

* support business counterparties on Lightspark on-ramp ([#873](https://github.com/solana-foundation/solana-developer-platform/pull/873)) ([4094f81](https://github.com/solana-foundation/solana-developer-platform/commit/4094f81676bb4b94274aa2baa91da0fe8ef0c456))
* add organization provider onboarding ([#844](https://github.com/solana-foundation/solana-developer-platform/pull/844)) ([496ac56](https://github.com/solana-foundation/solana-developer-platform/commit/496ac56a0b9b15ceeb2d4b7a7d7c32b4cd299efa))
* compliance advanced settings ui improvements ([#861](https://github.com/solana-foundation/solana-developer-platform/pull/861)) ([e24451e](https://github.com/solana-foundation/solana-developer-platform/commit/e24451e2865a823f13c3c2959d25c1efc6a2eb1a))
* **HOO-856:** move custody master key from plaintext env var to KMS envelope encryption ([#812](https://github.com/solana-foundation/solana-developer-platform/pull/812)) ([0d162f4](https://github.com/solana-foundation/solana-developer-platform/commit/0d162f402f3a73c4cd5ec94f71e9e58c5e73b0fa))

### Bug Fixes

* simplify API key wizard progress ([#869](https://github.com/solana-foundation/solana-developer-platform/pull/869)) ([2a4ac34](https://github.com/solana-foundation/solana-developer-platform/commit/2a4ac3496a58dd6bb8b2b26860f9bb8e0cc85588))
* resolve boolean query param parsing and allow cancelling pending_activation recurring payments ([#789](https://github.com/solana-foundation/solana-developer-platform/pull/789)) ([87dac13](https://github.com/solana-foundation/solana-developer-platform/commit/87dac130b34658a1e2bee8621ca74c9b3d6e36df))
* **api:** close DeepSec high-severity findings ([#848](https://github.com/solana-foundation/solana-developer-platform/pull/848)) ([68fe35d](https://github.com/solana-foundation/solana-developer-platform/commit/68fe35d3e4fd2036e8f7b649b74e53f5ddbf1188))

### Maintenance

* **deps:** bump the actions group across 1 directory with 10 updates ([#728](https://github.com/solana-foundation/solana-developer-platform/pull/728)) ([55e8acd](https://github.com/solana-foundation/solana-developer-platform/commit/55e8acd9df9cbd0802e66715b17a3d1a3b9d21d7))

## [0.44.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.43.1...v0.44.0) (2026-07-22)

### Features

* add additional form fields per asset type ([#828](https://github.com/solana-foundation/solana-developer-platform/pull/828)) ([9051b31](https://github.com/solana-foundation/solana-developer-platform/commit/9051b31d12391eeef90ae0f91995b9bc4885451c))

### Bug Fixes

* **tests:** standardize test runs on TEST_DATABASE_URL ([#852](https://github.com/solana-foundation/solana-developer-platform/pull/852)) ([a7cf826](https://github.com/solana-foundation/solana-developer-platform/commit/a7cf8265329e294e5ebc267d8b4eea6a863ca191))
* **e2e:** assert the signer UI the wallet fixtures dictate ([#856](https://github.com/solana-foundation/solana-developer-platform/pull/856)) ([511345b](https://github.com/solana-foundation/solana-developer-platform/commit/511345ba5f059dc7283c099a87c332382e4cb5ac))
* **api:** surface frozen token accounts as 400 ACCOUNT_FROZEN, not 502 ([#776](https://github.com/solana-foundation/solana-developer-platform/pull/776)) ([50b6f70](https://github.com/solana-foundation/solana-developer-platform/commit/50b6f70202520348e3d83a979a359a20d5dc4fab))
* counterparty data fill in ([#829](https://github.com/solana-foundation/solana-developer-platform/pull/829)) ([99194ae](https://github.com/solana-foundation/solana-developer-platform/commit/99194aeca2d3e60733aa4d99be6e0bec4f3ab27b))
* enable non-prod asset profiles and dark-mode wallet cards ([#847](https://github.com/solana-foundation/solana-developer-platform/pull/847)) ([6863901](https://github.com/solana-foundation/solana-developer-platform/commit/68639017c51d6bebee1d2fc001f98801d2d9ac9b))

### Refactors

* **api:** retire Cloudflare infrastructure ([#842](https://github.com/solana-foundation/solana-developer-platform/pull/842)) ([9f6a2c4](https://github.com/solana-foundation/solana-developer-platform/commit/9f6a2c4ff0d0c98d211932cfda4ff1591ababa70))

### Maintenance

* **deps:** bump @hono/node-server from 2.0.5 to 2.0.10 ([#846](https://github.com/solana-foundation/solana-developer-platform/pull/846)) ([4a3622f](https://github.com/solana-foundation/solana-developer-platform/commit/4a3622f3d40599323383aa2b10bde91873b10db4))
* **deps:** bump @hono/node-server from 2.0.4 to 2.0.5 ([#840](https://github.com/solana-foundation/solana-developer-platform/pull/840)) ([53c5a86](https://github.com/solana-foundation/solana-developer-platform/commit/53c5a86a8dbf99191749c816203f4dd2d77f2b56))

## [0.43.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.43.0...v0.43.1) (2026-07-21)

### Other Changes

* fix wallet setup footer dark mode ([#838](https://github.com/solana-foundation/solana-developer-platform/pull/838)) ([3f22ee9](https://github.com/solana-foundation/solana-developer-platform/commit/3f22ee9a4dedd8e51e7b060ad61874366056d516))
* fix organization bootstrap failure recovery ([#836](https://github.com/solana-foundation/solana-developer-platform/pull/836)) ([f6f61ee](https://github.com/solana-foundation/solana-developer-platform/commit/f6f61ee940808810100b015ac75019aef141383b))

## [0.43.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.42.0...v0.43.0) (2026-07-21)

### Features

* **payments:** reconcile Coinbase onramp webhooks and surface order economics ([#826](https://github.com/solana-foundation/solana-developer-platform/pull/826)) ([856a014](https://github.com/solana-foundation/solana-developer-platform/commit/856a014fd8234ac9384b2b6b75223311cd7f5746))
* HOO-681, HOO-680, HOO-683, HOO-679, HOO-682 - Advanced settings editor ([#806](https://github.com/solana-foundation/solana-developer-platform/pull/806)) ([bed4ba2](https://github.com/solana-foundation/solana-developer-platform/commit/bed4ba216b194b205278226ef5c21227364a807c))
* HOO-767 Add credential admin auth boundary ([#808](https://github.com/solana-foundation/solana-developer-platform/pull/808)) ([84106a5](https://github.com/solana-foundation/solana-developer-platform/commit/84106a5e2ff613dd508357b8c05a7939a377234e))
* share provider catalog metadata ([#813](https://github.com/solana-foundation/solana-developer-platform/pull/813)) ([afa8871](https://github.com/solana-foundation/solana-developer-platform/commit/afa8871c421eb07d7010967e46223b1fe3bd5836))
* **payments:** enable MoneyGram on-ramp with self-hosted pinned widget SDK ([#820](https://github.com/solana-foundation/solana-developer-platform/pull/820)) ([0807370](https://github.com/solana-foundation/solana-developer-platform/commit/0807370175b42a1913cf0751c972ab887ada057e))
* **api:** restrict recurring payment tokens to stablecoins and issued tokens ([#811](https://github.com/solana-foundation/solana-developer-platform/pull/811)) ([b509dc5](https://github.com/solana-foundation/solana-developer-platform/commit/b509dc528313f341043ade24aca0b8e0e879c3db))
* **web:** Add complete French UI translation catalogs ([#685](https://github.com/solana-foundation/solana-developer-platform/pull/685)) ([535c05b](https://github.com/solana-foundation/solana-developer-platform/commit/535c05b60e88fb0cd47ef05467aea134274afecf))

### Bug Fixes

* prevent organization provisioning races ([#833](https://github.com/solana-foundation/solana-developer-platform/pull/833)) ([94b960b](https://github.com/solana-foundation/solana-developer-platform/commit/94b960ba66f199fa9673e832c296e6a21ac66aae))
* surfpool test reliability ([#817](https://github.com/solana-foundation/solana-developer-platform/pull/817)) ([faff202](https://github.com/solana-foundation/solana-developer-platform/commit/faff202ae3f40cf60f78af56cba5fd0e3b0cd9ff))

### Maintenance

* add prod Cloud Run deploy workflow for sdp-api ([#825](https://github.com/solana-foundation/solana-developer-platform/pull/825)) ([f2ba580](https://github.com/solana-foundation/solana-developer-platform/commit/f2ba5800e1af42f66e37b3aff81302faf0b06769))

### Other Changes

* fix language picker layout shift ([#832](https://github.com/solana-foundation/solana-developer-platform/pull/832)) ([446887b](https://github.com/solana-foundation/solana-developer-platform/commit/446887b2d767aafa5ffad5ae77cf2a9b40b7d2d9))

## [0.42.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.41.0...v0.42.0) (2026-07-20)

### Features

* **api:** build Kora-sponsored transactions for payment request QRs ([#774](https://github.com/solana-foundation/solana-developer-platform/pull/774)) ([446c1cf](https://github.com/solana-foundation/solana-developer-platform/commit/446c1cf81a0c062b2add155b2e5ed3ed6d9e7b63))
* dark mode theme ([#702](https://github.com/solana-foundation/solana-developer-platform/pull/702)) ([2024ab2](https://github.com/solana-foundation/solana-developer-platform/commit/2024ab2f4ceaf2d1f7b38579a6bc0cc950ac1e58))
* **web:** redesign Payments home and add transaction ledger ([#801](https://github.com/solana-foundation/solana-developer-platform/pull/801)) ([a99bfc0](https://github.com/solana-foundation/solana-developer-platform/commit/a99bfc0bb282d11baa3270c4cf74d689089aa98b))
* **payments:** remove recurring payments master flag ([#766](https://github.com/solana-foundation/solana-developer-platform/pull/766)) ([6799cb3](https://github.com/solana-foundation/solana-developer-platform/commit/6799cb30f8b6f1240204b1a44da9b26a43dff04f))
* **web:** add approval inbox and decision flow ([#739](https://github.com/solana-foundation/solana-developer-platform/pull/739)) ([ce50e89](https://github.com/solana-foundation/solana-developer-platform/commit/ce50e897793180a855453461315882b9adc3bd19))
* **web:** set externalId from a Reference field in batch send ([#753](https://github.com/solana-foundation/solana-developer-platform/pull/753)) ([f06f200](https://github.com/solana-foundation/solana-developer-platform/commit/f06f2009c0ccb911788ba3f5abb069279eb01c41))
* **web:** add policy controls overview ([#737](https://github.com/solana-foundation/solana-developer-platform/pull/737)) ([2ea1dea](https://github.com/solana-foundation/solana-developer-platform/commit/2ea1deabbf6f8a5f686f097c4b5e174912f84e16))
* improve recurring payments ui ([#749](https://github.com/solana-foundation/solana-developer-platform/pull/749)) ([99d33a3](https://github.com/solana-foundation/solana-developer-platform/commit/99d33a37d2acfdc89d0d90bdd34a89f45b23fe1c))
* use ring instead of shadow+border ([#742](https://github.com/solana-foundation/solana-developer-platform/pull/742)) ([d6361f6](https://github.com/solana-foundation/solana-developer-platform/commit/d6361f6126b10530f91b49a725aa0df8a4a551c5))
* **web:** rebuild wallet policy authoring (PRO-1546) ([#730](https://github.com/solana-foundation/solana-developer-platform/pull/730)) ([f8ea849](https://github.com/solana-foundation/solana-developer-platform/commit/f8ea8490f30f7db8721357e77e7aaed3bfeb531f))
* remove svix as a dependency and recommend ngrok ([#740](https://github.com/solana-foundation/solana-developer-platform/pull/740)) ([4e4ae24](https://github.com/solana-foundation/solana-developer-platform/commit/4e4ae24ac083f29dbd8d707884e3ef8fb5ff295e))
* **policy:** add wallet policy audit explorer ([#732](https://github.com/solana-foundation/solana-developer-platform/pull/732)) ([5078047](https://github.com/solana-foundation/solana-developer-platform/commit/50780476a416904868c4535b25c07b5a9028dcbd))
* **i18n:** automate missing translations in release PRs ([#724](https://github.com/solana-foundation/solana-developer-platform/pull/724)) ([51b8458](https://github.com/solana-foundation/solana-developer-platform/commit/51b845889b85995cbaff6c3042020e24ab691623))
* **web:** add API key wallet and policy authoring ([#731](https://github.com/solana-foundation/solana-developer-platform/pull/731)) ([cff7dfc](https://github.com/solana-foundation/solana-developer-platform/commit/cff7dfcc586df1ac992ac5615b92b963a6dbf1a6))
* **policy:** add paginated policy control inventory ([#729](https://github.com/solana-foundation/solana-developer-platform/pull/729)) ([3dcf3d8](https://github.com/solana-foundation/solana-developer-platform/commit/3dcf3d8b6991c8b00792140071e80ed2bab80369))
* **policy:** add audit and revision detail endpoints ([#720](https://github.com/solana-foundation/solana-developer-platform/pull/720)) ([3d93d5b](https://github.com/solana-foundation/solana-developer-platform/commit/3d93d5b202f431f2b3ddd9bffd5bcf0daafcf5af))
* **api:** add API-key policy authoring endpoints (PRO-1534) ([#722](https://github.com/solana-foundation/solana-developer-platform/pull/722)) ([f944a46](https://github.com/solana-foundation/solana-developer-platform/commit/f944a460b2fd89d950d0571182c00f02b69050e3))
* **policy:** expose complete wallet policy rule schema ([#719](https://github.com/solana-foundation/solana-developer-platform/pull/719)) ([b0ffdbb](https://github.com/solana-foundation/solana-developer-platform/commit/b0ffdbb1d8884be6c553537145e914f3fbaf0a44))
* **sdp-api:** cron job entrypoint + GCP Cloud Run deploy (dev) ([#718](https://github.com/solana-foundation/solana-developer-platform/pull/718)) ([5bb35f9](https://github.com/solana-foundation/solana-developer-platform/commit/5bb35f9be51d375554e8ee5663f1939f639f80f3))

### Bug Fixes

* **web:** follow system theme with next-themes ([#805](https://github.com/solana-foundation/solana-developer-platform/pull/805)) ([9136999](https://github.com/solana-foundation/solana-developer-platform/commit/91369997d77f7e65eb404a31e854c511fc8a9d9b))
* **web:** harmonize counterparty table styling ([#803](https://github.com/solana-foundation/solana-developer-platform/pull/803)) ([0bd322d](https://github.com/solana-foundation/solana-developer-platform/commit/0bd322d11d012609dfc38f6a5ac53bf660e6fe76))
* **web:** stop wallet action menu layout shift ([#796](https://github.com/solana-foundation/solana-developer-platform/pull/796)) ([848fbdf](https://github.com/solana-foundation/solana-developer-platform/commit/848fbdf7ac2ac03f9b647dea44b53607f1231ce8))
* **web:** align wallet creation with shared form layout ([#795](https://github.com/solana-foundation/solana-developer-platform/pull/795)) ([bae123e](https://github.com/solana-foundation/solana-developer-platform/commit/bae123e3d00f86e9497be01c46253b8f854e1d9a))
* **web:** align wallet policy stepper with header actions ([#788](https://github.com/solana-foundation/solana-developer-platform/pull/788)) ([c3c41b5](https://github.com/solana-foundation/solana-developer-platform/commit/c3c41b596fd90c3b7d3c9fc39310e44f93d46f3e))
* **web:** respect reduced motion in skeleton loaders ([#773](https://github.com/solana-foundation/solana-developer-platform/pull/773)) ([750b6ff](https://github.com/solana-foundation/solana-developer-platform/commit/750b6ff65c16a50df8e4eed03e1384151c157974))
* **api:** enforce corridor support matrix in ramp quote path ([#752](https://github.com/solana-foundation/solana-developer-platform/pull/752)) ([83f9d16](https://github.com/solana-foundation/solana-developer-platform/commit/83f9d163500a0d84875c023dc7de3a4003366c07))
* **payments:** honor Idempotency-Key for POST /transfer-batches ([#751](https://github.com/solana-foundation/solana-developer-platform/pull/751)) ([bddeede](https://github.com/solana-foundation/solana-developer-platform/commit/bddeede1e516a9e1ee4754bcf2a08105557fcbf2))
* **deps:** bump hono and @sentry, pin fast-uri/postcss to clear runtime advisories ([#754](https://github.com/solana-foundation/solana-developer-platform/pull/754)) ([84e4432](https://github.com/solana-foundation/solana-developer-platform/commit/84e4432f350f4184e97e117c394427d84be38cde))
* **config:** propagate recurring collection settings ([#712](https://github.com/solana-foundation/solana-developer-platform/pull/712)) ([d6f8910](https://github.com/solana-foundation/solana-developer-platform/commit/d6f89106b4a9dadce081045a072a14ecc5b88102))
* keep Cloudflare deploy production-only ([#736](https://github.com/solana-foundation/solana-developer-platform/pull/736)) ([38aadf4](https://github.com/solana-foundation/solana-developer-platform/commit/38aadf4733680cfba2687a1894f11d8e4e92cb38))
* business counterparties can't complete a Lightspark off-ramp ([#706](https://github.com/solana-foundation/solana-developer-platform/pull/706)) ([92ca38d](https://github.com/solana-foundation/solana-developer-platform/commit/92ca38d564967a2280a0ef9c676dee6781697e9d))

### Performance Improvements

* **web:** add immediate dashboard navigation feedback ([#771](https://github.com/solana-foundation/solana-developer-platform/pull/771)) ([4788698](https://github.com/solana-foundation/solana-developer-platform/commit/478869821d4465078bac33c6f5e14cfbbe7f5e6e))
* **web:** defer wallet activity below viewport ([#793](https://github.com/solana-foundation/solana-developer-platform/pull/793)) ([8a00bdd](https://github.com/solana-foundation/solana-developer-platform/commit/8a00bdd61700916d2a45e38be56b2dee48c8888d))
* **web:** add home and payments route loading states ([#772](https://github.com/solana-foundation/solana-developer-platform/pull/772)) ([6885173](https://github.com/solana-foundation/solana-developer-platform/commit/688517324bd4c1dde49809d9e5586f7e3cda64e9))
* **web:** eliminate wallet route loading gaps ([#767](https://github.com/solana-foundation/solana-developer-platform/pull/767)) ([1cf677e](https://github.com/solana-foundation/solana-developer-platform/commit/1cf677e00513d3d250bb36dc42e7071a9f2a2fc3))
* **web:** reduce dashboard round trips ([#763](https://github.com/solana-foundation/solana-developer-platform/pull/763)) ([21d054c](https://github.com/solana-foundation/solana-developer-platform/commit/21d054c01976b5b827f6e88d22806469e86a8b1a))
* **web:** add operations route loading states ([#768](https://github.com/solana-foundation/solana-developer-platform/pull/768)) ([d180617](https://github.com/solana-foundation/solana-developer-platform/commit/d180617652c614f3d66040f08c32309b7662c248))
* **wallets:** skip balance RPC for metadata reads ([#770](https://github.com/solana-foundation/solana-developer-platform/pull/770)) ([537823a](https://github.com/solana-foundation/solana-developer-platform/commit/537823a94d2a022fa9f3ddff957dcae3bc36a366))
* **api:** reduce Node/GCP request latency ([#762](https://github.com/solana-foundation/solana-developer-platform/pull/762)) ([9fcba76](https://github.com/solana-foundation/solana-developer-platform/commit/9fcba76df84e149c394b62fd1c02cb2a88140727))

### Maintenance

* **security:** add Hacktron review rules ([#726](https://github.com/solana-foundation/solana-developer-platform/pull/726)) ([4904e45](https://github.com/solana-foundation/solana-developer-platform/commit/4904e45f4917d6f9385e962c20eb10ee3ad578da))
* improve local onboarding experience ([#713](https://github.com/solana-foundation/solana-developer-platform/pull/713)) ([cd8f040](https://github.com/solana-foundation/solana-developer-platform/commit/cd8f040765a12d9d97add826fff5ee8839d3502a))

## [0.41.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.40.0...v0.41.0) (2026-07-15)

### Features

* **HOO-716:** idempotency for POST /transfers ([#710](https://github.com/solana-foundation/solana-developer-platform/pull/710)) ([2ee52e6](https://github.com/solana-foundation/solana-developer-platform/commit/2ee52e6c636742bce898354f58df9a915db7899a))
* add counterparty requirements endpoint to public openapi spec ([#698](https://github.com/solana-foundation/solana-developer-platform/pull/698)) ([8e8df25](https://github.com/solana-foundation/solana-developer-platform/commit/8e8df2543521d2a79e4235fbb3854b862d53099d))
* return idempotency key and server-timing for the response ([#681](https://github.com/solana-foundation/solana-developer-platform/pull/681)) ([bde2698](https://github.com/solana-foundation/solana-developer-platform/commit/bde26980fac1d41f96aa32417ac8e5bfed9ffa40))

### Bug Fixes

* enforce counterparty addresss in playground ([#705](https://github.com/solana-foundation/solana-developer-platform/pull/705)) ([add795c](https://github.com/solana-foundation/solana-developer-platform/commit/add795c076ce36ab1aee4307fbbdf8b16de99051))
* minor ui fixes ([#669](https://github.com/solana-foundation/solana-developer-platform/pull/669)) ([d529bb4](https://github.com/solana-foundation/solana-developer-platform/commit/d529bb44ddeb234b7f3cf36c999c45f64248f8d5))
* api playground crashing due to i18n mis-interpolation ([#699](https://github.com/solana-foundation/solana-developer-platform/pull/699)) ([e26302f](https://github.com/solana-foundation/solana-developer-platform/commit/e26302ff54bfd031a1c337be543afdf4daac21e0))

### Refactors

* isolate custody wallet provisioning ([#690](https://github.com/solana-foundation/solana-developer-platform/pull/690)) ([1b1facf](https://github.com/solana-foundation/solana-developer-platform/commit/1b1facfe0ffb291626a10cf7438ad350a17681be))
* **sdp-api:** remove remaining workspace compatibility shims ([#688](https://github.com/solana-foundation/solana-developer-platform/pull/688)) ([9db1a7a](https://github.com/solana-foundation/solana-developer-platform/commit/9db1a7a4214be7b2f7a35ffa5abd3954bc6e3f06))
* harden workspace module isolation ([#692](https://github.com/solana-foundation/solana-developer-platform/pull/692)) ([31e0dc6](https://github.com/solana-foundation/solana-developer-platform/commit/31e0dc6b9ea07ff23facc8ad7ad7ab9d1d4b2a9a))
* **payments:** extract recurring payment lifecycle ([#689](https://github.com/solana-foundation/solana-developer-platform/pull/689)) ([369ff70](https://github.com/solana-foundation/solana-developer-platform/commit/369ff70b66b90a2a3790527703d391c738a27155))

### Maintenance

* remove create project endpoint ([#696](https://github.com/solana-foundation/solana-developer-platform/pull/696)) ([31a2eb1](https://github.com/solana-foundation/solana-developer-platform/commit/31a2eb1bbc51c45687710a3378d4b0a726ee66a3))

## [0.40.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.39.0...v0.40.0) (2026-07-11)

### Features

* **web:** add UI i18n foundation ([#670](https://github.com/solana-foundation/solana-developer-platform/pull/670)) ([2f770de](https://github.com/solana-foundation/solana-developer-platform/commit/2f770de88bf5cc8d57c54eea0a537b69c2701137))
* currency picker for asset profiles and fixes ([#664](https://github.com/solana-foundation/solana-developer-platform/pull/664)) ([e887870](https://github.com/solana-foundation/solana-developer-platform/commit/e887870566b295df9d1a141c49ba662a2461fa6b))

### Bug Fixes

* **API:** Detect Postgres unique violations by SQLSTATE, not SQLite text ([#587](https://github.com/solana-foundation/solana-developer-platform/pull/587)) ([43baaa5](https://github.com/solana-foundation/solana-developer-platform/commit/43baaa57f70f8f575cf145f2edb0ea61d2b787ae))
* **payments:** accept well-known token symbols anywhere a token mint is accepted ([#660](https://github.com/solana-foundation/solana-developer-platform/pull/660)) ([1819486](https://github.com/solana-foundation/solana-developer-platform/commit/18194865f5e5eecbd1ab863adff8ca49de4cab3f))
* asset profiles management ui tweaks and improvements ([#655](https://github.com/solana-foundation/solana-developer-platform/pull/655)) ([196b1f3](https://github.com/solana-foundation/solana-developer-platform/commit/196b1f3742be1b4cdb20438c6687fcd3f2b9930c))
* eliminate unsafe float arithmetic on money amounts ([#654](https://github.com/solana-foundation/solana-developer-platform/pull/654)) ([0ecfeae](https://github.com/solana-foundation/solana-developer-platform/commit/0ecfeae61f90da205919667010b4dd08d1b4bee4))
* **sdp-api:** document wallet inputs as the provider walletId ([#647](https://github.com/solana-foundation/solana-developer-platform/pull/647)) ([6e6bcd9](https://github.com/solana-foundation/solana-developer-platform/commit/6e6bcd9a3193522399e306456787559f0d4b0933))
* Asset profiles UI fixes and updates ([#646](https://github.com/solana-foundation/solana-developer-platform/pull/646)) ([954afc7](https://github.com/solana-foundation/solana-developer-platform/commit/954afc73a0e5b02f146a2c7cbcb55baa4aab7b89))
* **rpc:** add per-request transport deadline to RPC client ([#637](https://github.com/solana-foundation/solana-developer-platform/pull/637)) ([81e2ef2](https://github.com/solana-foundation/solana-developer-platform/commit/81e2ef2680bbe8a6f5971d940208caaf78ea2afa))

### Refactors

* move issuance internals into workspace package ([#653](https://github.com/solana-foundation/solana-developer-platform/pull/653)) ([88fd198](https://github.com/solana-foundation/solana-developer-platform/commit/88fd19849917207c426594eb4aaea975cfadd95b))
* **sdp-api:** drop @sdp/solana re-export shims ([#642](https://github.com/solana-foundation/solana-developer-platform/pull/642)) ([f96ba8f](https://github.com/solana-foundation/solana-developer-platform/commit/f96ba8f47bcd7d47dcf9f7ad14a3a47af7a124f9))

### Other Changes

* Add Validation Cloud as an RPC provider ([#657](https://github.com/solana-foundation/solana-developer-platform/pull/657)) ([5bc65d9](https://github.com/solana-foundation/solana-developer-platform/commit/5bc65d996599314fd3b274bca365fc9c9ee920b1))

## [0.39.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.38.0...v0.39.0) (2026-07-09)

### Features

* HOO-671 Asset profile creation UI ([#579](https://github.com/solana-foundation/solana-developer-platform/pull/579)) ([644a330](https://github.com/solana-foundation/solana-developer-platform/commit/644a330dbef0b04f20f5600bdcbf5a5d615f22d5))

### Bug Fixes

* sync Stripe and Mural secrets to the deployed worker ([#643](https://github.com/solana-foundation/solana-developer-platform/pull/643)) ([9fa00fa](https://github.com/solana-foundation/solana-developer-platform/commit/9fa00fa2d28947908782ae641b65b8ef78d282d9))

### Refactors

* **sdp-api:** drop @sdp/rpc re-export shims ([#628](https://github.com/solana-foundation/solana-developer-platform/pull/628)) ([735ff69](https://github.com/solana-foundation/solana-developer-platform/commit/735ff694adda7a1f8929ff6483ed344b45b253f0))

## [0.38.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.37.0...v0.38.0) (2026-07-09)

### Features

* ramp support matrix revamp (ISO, countries, entities, limits) + provider availability UX ([#635](https://github.com/solana-foundation/solana-developer-platform/pull/635)) ([b137822](https://github.com/solana-foundation/solana-developer-platform/commit/b1378228e7e122ea3080f4bc91e6dc437e4bcea7))
* add Stripe ramp provider (on-ramp session widget) ([#631](https://github.com/solana-foundation/solana-developer-platform/pull/631)) ([b6402b7](https://github.com/solana-foundation/solana-developer-platform/commit/b6402b77a48519ec148d5b8b0c214d1143ac01db))
* add Mural Pay ramp provider (on-ramp) ([#632](https://github.com/solana-foundation/solana-developer-platform/pull/632)) ([fa14064](https://github.com/solana-foundation/solana-developer-platform/commit/fa14064349dc5186eac6e9be426962d9109e0933))

### Bug Fixes

* **observability:** gate Sentry to deployed environments and type invalid-address errors ([#630](https://github.com/solana-foundation/solana-developer-platform/pull/630)) ([93997d5](https://github.com/solana-foundation/solana-developer-platform/commit/93997d5db7b9caecd9ca57ceb3b1b2166a258740))

### Refactors

* move payments internals into workspace package ([#625](https://github.com/solana-foundation/solana-developer-platform/pull/625)) ([9726755](https://github.com/solana-foundation/solana-developer-platform/commit/972675501b166e4e74290445b0e9f24d14ce3b9c))
* move solana internals into workspace package ([#623](https://github.com/solana-foundation/solana-developer-platform/pull/623)) ([6a2ae8a](https://github.com/solana-foundation/solana-developer-platform/commit/6a2ae8a8d0d6995c03ce2def83f28afd79364df3))
* move custody internals into workspace package ([#624](https://github.com/solana-foundation/solana-developer-platform/pull/624)) ([a02d305](https://github.com/solana-foundation/solana-developer-platform/commit/a02d30599ca66ef5cc5f9674b7e9798b3da9f55f))

## [0.37.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.36.0...v0.37.0) (2026-07-08)

### Features

* **policy:** expose wallet evaluation audit visibility ([#604](https://github.com/solana-foundation/solana-developer-platform/pull/604)) ([5f4e854](https://github.com/solana-foundation/solana-developer-platform/commit/5f4e854df89aa1a61571bf2cc2e72a251b8e5751))
* **api:** add credential redaction baseline ([#606](https://github.com/solana-foundation/solana-developer-platform/pull/606)) ([6ba59eb](https://github.com/solana-foundation/solana-developer-platform/commit/6ba59eb7a469f08e62bc1a3be7d3720798e93dbb))
* **sdp-api:** HOO-661 Asset profiles API ([#465](https://github.com/solana-foundation/solana-developer-platform/pull/465)) ([cd88973](https://github.com/solana-foundation/solana-developer-platform/commit/cd88973a9913b4590b61dc4f634f6fc8d0e5c945))
* **sdp-api:** HOO-777 Add IBM Haven as a new custody/signing provider ([#585](https://github.com/solana-foundation/solana-developer-platform/pull/585)) ([50e7463](https://github.com/solana-foundation/solana-developer-platform/commit/50e7463d13f9fa438719a8ee9de01c0288471880))
* **api:** add credential secret store boundary (HOO-765) ([#580](https://github.com/solana-foundation/solana-developer-platform/pull/580)) ([2b2feb2](https://github.com/solana-foundation/solana-developer-platform/commit/2b2feb23362d73670a476a461221a2860dac16b7))

### Bug Fixes

* **sdp-api:** create the test database before running pnpm test ([#488](https://github.com/solana-foundation/solana-developer-platform/pull/488)) ([bcb43f1](https://github.com/solana-foundation/solana-developer-platform/commit/bcb43f1449bc4947a78a8279b7428e106c268572))

### Refactors

* move RPC internals into workspace package ([#608](https://github.com/solana-foundation/solana-developer-platform/pull/608)) ([c67284e](https://github.com/solana-foundation/solana-developer-platform/commit/c67284ea632357ad83c9a868e833dccc9cf50c4c))
* **sdp-api:** standardize ramp providers into per-capability directories with webhook processors (PRO-1532) ([#618](https://github.com/solana-foundation/solana-developer-platform/pull/618)) ([f2740cc](https://github.com/solana-foundation/solana-developer-platform/commit/f2740ccf25caa2e1e9d096dc2ee932b418ea7d90))

## [0.36.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.35.1...v0.36.0) (2026-07-07)

### Features

* **issuance:** allow manual fee payer when deploying through Kora fails ([#601](https://github.com/solana-foundation/solana-developer-platform/pull/601)) ([6fbb352](https://github.com/solana-foundation/solana-developer-platform/commit/6fbb3529b3150afa5f98c6489f9d9b73986a32c7))

### Maintenance

* create release branch when ref update returns 422 ([#602](https://github.com/solana-foundation/solana-developer-platform/pull/602)) ([fffefed](https://github.com/solana-foundation/solana-developer-platform/commit/fffefede848272094889737e4df021f060b6634e))

## [0.35.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.35.0...v0.35.1) (2026-07-07)

### Maintenance

* create signed release PR commits ([ef053df](https://github.com/solana-foundation/solana-developer-platform/commit/ef053df212faec0d3236597dc3467b7264c21f34))
* release through auto-merged PR ([#597](https://github.com/solana-foundation/solana-developer-platform/pull/597)) ([0b20f73](https://github.com/solana-foundation/solana-developer-platform/commit/0b20f737c9e36f5b1395492ec8d8f7cb5ee936b5))
* sign generated release commits ([#596](https://github.com/solana-foundation/solana-developer-platform/pull/596)) ([c3d43ff](https://github.com/solana-foundation/solana-developer-platform/commit/c3d43ff628aedcd876ab8e7fa2551d872fbe36fd))
* release directly after production approval ([#586](https://github.com/solana-foundation/solana-developer-platform/pull/586)) ([15ac676](https://github.com/solana-foundation/solana-developer-platform/commit/15ac6765f7a36de9f400611ff4b119a4f56ee1f9))
* harden npm and GitHub Actions supply chain ([#593](https://github.com/solana-foundation/solana-developer-platform/pull/593)) ([eb59d6b](https://github.com/solana-foundation/solana-developer-platform/commit/eb59d6b95989b7a3e5e9b14a7b6ee26fc519667d))

## [0.35.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.34.0...v0.35.0) (2026-07-06)

### Features

* **ramps:** Coinbase Onramp (headless v2 Apple Pay) provider ([#590](https://github.com/solana-foundation/solana-developer-platform/pull/590)) ([ec7119c](https://github.com/solana-foundation/solana-developer-platform/commit/ec7119c322cea87dc63afd30fd54e3c85d700c78))
* finalize recurring payment detail UI ([#582](https://github.com/solana-foundation/solana-developer-platform/pull/582)) ([d69b4de](https://github.com/solana-foundation/solana-developer-platform/commit/d69b4deb5a52a4999db190b9c2a2ef8328080d29))

### Bug Fixes

* **payments:** remove POST /transfers/prepare — prepared transfers polluted history as failed ([#589](https://github.com/solana-foundation/solana-developer-platform/pull/589)) ([7709468](https://github.com/solana-foundation/solana-developer-platform/commit/770946822c4cccdd3a3b4ceb12e21b7fb7e94aff))
* **observability:** set PagerDuty payload.source so kora alerts deliver ([#576](https://github.com/solana-foundation/solana-developer-platform/pull/576)) ([eec6c84](https://github.com/solana-foundation/solana-developer-platform/commit/eec6c84aeaaec774dc0ae5b23b173fb4ca87ad07))

### Documentation

* drop stale infra/kora entry from repository map ([#583](https://github.com/solana-foundation/solana-developer-platform/pull/583)) ([85414fe](https://github.com/solana-foundation/solana-developer-platform/commit/85414fe17aeeebedff117f7c84ab3ecf7eb809b3))

### Refactors

* **sdp-web:** extract shared proxyToSdpApi helper for dashboard API routes ([#592](https://github.com/solana-foundation/solana-developer-platform/pull/592)) ([ebb689a](https://github.com/solana-foundation/solana-developer-platform/commit/ebb689a8d85f57eba62fa9f19166dce65f9f2ac4))

### Maintenance

* **kora:** remove grafana observability (consolidated into sdp-infra) ([#591](https://github.com/solana-foundation/solana-developer-platform/pull/591)) ([a9fba02](https://github.com/solana-foundation/solana-developer-platform/commit/a9fba02db9743135682693aa1e617451d01da06f))

### Other Changes

* first time login fix ([#594](https://github.com/solana-foundation/solana-developer-platform/pull/594)) ([fac503c](https://github.com/solana-foundation/solana-developer-platform/commit/fac503cd1ac477c9d2b0befb32fddc5f4cb5bffe))

## [0.34.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.33.0...v0.34.0) (2026-07-02)

### Features

* wire recurring payment cron automation ([#570](https://github.com/solana-foundation/solana-developer-platform/pull/570)) ([0a24f9c](https://github.com/solana-foundation/solana-developer-platform/commit/0a24f9c7046bf0bc5c632b7ab176f42f124f7d0a))
* **payments:** offer all well-known tokens when creating payment requests ([#575](https://github.com/solana-foundation/solana-developer-platform/pull/575)) ([ecce5fe](https://github.com/solana-foundation/solana-developer-platform/commit/ecce5fefa32e9226e303549c165b841859f52eee))
* **payments:** label custom tokens in batch asset picker ([#553](https://github.com/solana-foundation/solana-developer-platform/pull/553)) ([30a2c99](https://github.com/solana-foundation/solana-developer-platform/commit/30a2c99d06a9b19ef513f8be12344ed04ff8f6e7))
* **sdp-api:** add provider credential custody tables (HOO-764) ([#555](https://github.com/solana-foundation/solana-developer-platform/pull/555)) ([d703d44](https://github.com/solana-foundation/solana-developer-platform/commit/d703d4465b1f39f49c2a3cf8b8c5c9c62b7895bb))
* **api:** add approval request persistence ([#554](https://github.com/solana-foundation/solana-developer-platform/pull/554)) ([31e9772](https://github.com/solana-foundation/solana-developer-platform/commit/31e9772b1661b6f73334a5165389a1eb5ec6d536))
* **sdp-api:** forward user_id to Kora on sign calls (PRO-1348) ([#548](https://github.com/solana-foundation/solana-developer-platform/pull/548)) ([2850fce](https://github.com/solana-foundation/solana-developer-platform/commit/2850fce4657d4d7f62967c8305e2d103d207adef))
* add recurring payment lifecycle controls ([#550](https://github.com/solana-foundation/solana-developer-platform/pull/550)) ([1639344](https://github.com/solana-foundation/solana-developer-platform/commit/16393444c1d6769a869b2a97fb2638d1b0b3e34d))
* **payments:** batch send — recipient selection, bulk import, custom mints ([#549](https://github.com/solana-foundation/solana-developer-platform/pull/549)) ([e4b67b7](https://github.com/solana-foundation/solana-developer-platform/commit/e4b67b7d75a6144bcbfa2eb4f876323054bd8c4f))
* **api-keys:** surface wallet policy access ([#545](https://github.com/solana-foundation/solana-developer-platform/pull/545)) ([ec3fc29](https://github.com/solana-foundation/solana-developer-platform/commit/ec3fc292e6cb8ae07b1f05b48a1c80a5fc3b319f))
* **payments:** add recurring payment create flow ([#537](https://github.com/solana-foundation/solana-developer-platform/pull/537)) ([e6fb3f9](https://github.com/solana-foundation/solana-developer-platform/commit/e6fb3f973a21e24cd6d74948ff6fbba2d9a6723e))
* **payments:** add recurring payment update API ([#547](https://github.com/solana-foundation/solana-developer-platform/pull/547)) ([b78599c](https://github.com/solana-foundation/solana-developer-platform/commit/b78599cf343f86c9c2baced635b58b13ef28ec59))
* **sdp-api:** batch payment transfers to multiple counterparties ([#535](https://github.com/solana-foundation/solana-developer-platform/pull/535)) ([c3906dd](https://github.com/solana-foundation/solana-developer-platform/commit/c3906dd95f3ddd10a3e7876e897ffc4e5ee2bc0f))
* **sdp-api:** scaffold batch payments table ([#534](https://github.com/solana-foundation/solana-developer-platform/pull/534)) ([a5cf049](https://github.com/solana-foundation/solana-developer-platform/commit/a5cf0492cce05faef8482acb73689947aff1db7f))
* **web:** add recurring payment list and detail views ([#527](https://github.com/solana-foundation/solana-developer-platform/pull/527)) ([ffa7591](https://github.com/solana-foundation/solana-developer-platform/commit/ffa7591bf3a05b0b41465362207dfb00c809e3fb))
* **web:** add wallet policy operation rules flow ([#529](https://github.com/solana-foundation/solana-developer-platform/pull/529)) ([33ae6ec](https://github.com/solana-foundation/solana-developer-platform/commit/33ae6ec41c0ac3466f0ee3c23bdb58e7435df748))
* **web:** add recurring payments dashboard plumbing ([#525](https://github.com/solana-foundation/solana-developer-platform/pull/525)) ([4c0e2c7](https://github.com/solana-foundation/solana-developer-platform/commit/4c0e2c7f7ea57e3e92fcf7c93e577caf0ca7eae0))
* **api:** harden recurring activation recovery ([#523](https://github.com/solana-foundation/solana-developer-platform/pull/523)) ([1bef4c3](https://github.com/solana-foundation/solana-developer-platform/commit/1bef4c3378517ef5dbd106947b899efb52458d71))
* **api:** add recurring payment lifecycle routes ([#517](https://github.com/solana-foundation/solana-developer-platform/pull/517)) ([1241c12](https://github.com/solana-foundation/solana-developer-platform/commit/1241c1239a147c2ecf97ed426b0642e0c1a56b18))
* **sdp-web:** HOO-475 - Show signer authority indicator for Freeze and Pause actions ([#450](https://github.com/solana-foundation/solana-developer-platform/pull/450)) ([d8a9660](https://github.com/solana-foundation/solana-developer-platform/commit/d8a9660f4b12660baa8773f1c990c97869f0f826))
* HOO-709 Suport native fee payments using NativeAdapter ([#521](https://github.com/solana-foundation/solana-developer-platform/pull/521)) ([adf47b0](https://github.com/solana-foundation/solana-developer-platform/commit/adf47b097c8c1c5bfc1493c2310676a58f66fc03))
* **payments:** settle payment requests on read via Solana Pay reference ([#522](https://github.com/solana-foundation/solana-developer-platform/pull/522)) ([849014f](https://github.com/solana-foundation/solana-developer-platform/commit/849014f841b6512fbbd35a1ee4b0475f90e2bb34))
* **payments:** request-for-payment links with Solana Pay QR + reconciliation ([#515](https://github.com/solana-foundation/solana-developer-platform/pull/515)) ([9d322e0](https://github.com/solana-foundation/solana-developer-platform/commit/9d322e0503f723615b3196995b6069971a8c8275))

### Bug Fixes

* **payments:** revalidate wallet and counterparty caches in action wizards ([#577](https://github.com/solana-foundation/solana-developer-platform/pull/577)) ([da4c559](https://github.com/solana-foundation/solana-developer-platform/commit/da4c559732cc6852be3de2146a224c77dfebec76))
* **api:** surface typed errors from on-chain submit and confirm paths ([#574](https://github.com/solana-foundation/solana-developer-platform/pull/574)) ([a66aa6a](https://github.com/solana-foundation/solana-developer-platform/commit/a66aa6a67ea4dd05c8d5e7c8164402211b557bee))
* **ramps:** normalize subdivision codes to BVNK's 2-char stateCode ([#573](https://github.com/solana-foundation/solana-developer-platform/pull/573)) ([f9c0a46](https://github.com/solana-foundation/solana-developer-platform/commit/f9c0a469c47bb6313d6afa295dc8738957d82ee9))
* **counterparties:** validate dateOfBirth and phone identity fields ([#572](https://github.com/solana-foundation/solana-developer-platform/pull/572)) ([42cc472](https://github.com/solana-foundation/solana-developer-platform/commit/42cc4729cc7549ca531f92b2b87fc5a4ed3f707a))
* **payments:** include SOL in Pay and Batch asset options ([#571](https://github.com/solana-foundation/solana-developer-platform/pull/571)) ([1ce8a34](https://github.com/solana-foundation/solana-developer-platform/commit/1ce8a34d32da640ccb495699305fad7a8e276f6b))
* **sdp-web:** compliance screening with provider risk cards ([#533](https://github.com/solana-foundation/solana-developer-platform/pull/533)) ([8d292ff](https://github.com/solana-foundation/solana-developer-platform/commit/8d292ff822fe524acde463a77412e51fc5657c37))
* standardize UI for lightspark/bvnk and ramps in general ([#531](https://github.com/solana-foundation/solana-developer-platform/pull/531)) ([8b45e0e](https://github.com/solana-foundation/solana-developer-platform/commit/8b45e0ed6262b5b35265c2a9dd4a0fe434d33350))
* bvnk onramp/offramp bugs and add tests ([#530](https://github.com/solana-foundation/solana-developer-platform/pull/530)) ([df7570e](https://github.com/solana-foundation/solana-developer-platform/commit/df7570e5ce7fe2a93631b4c292b0949296dfc025))

### Documentation

* align Node/pnpm prerequisites with package.json engines ([#556](https://github.com/solana-foundation/solana-developer-platform/pull/556)) ([9692927](https://github.com/solana-foundation/solana-developer-platform/commit/969292751257edfd2809f38ba5e7e5ece5e9976f))

### Refactors

* **payments:** remove ramp execute endpoints, keep quote-only flow ([#552](https://github.com/solana-foundation/solana-developer-platform/pull/552)) ([3e7def4](https://github.com/solana-foundation/solana-developer-platform/commit/3e7def41d1049cd7c8604dc2dfc8dda72a7793c5))
* centralize well-known token mints into a shared registry ([#520](https://github.com/solana-foundation/solana-developer-platform/pull/520)) ([fedd439](https://github.com/solana-foundation/solana-developer-platform/commit/fedd4393e78de8b52d600936418806b2192d98b3))

### Maintenance

* **surfpool:** finish browser e2e runbook ([#546](https://github.com/solana-foundation/solana-developer-platform/pull/546)) ([fd22072](https://github.com/solana-foundation/solana-developer-platform/commit/fd22072fb82ec90849dbf2b77d38e50b1e5ea0b0))
* **payments:** fix hardcoded expiry in payment-request repo test ([#551](https://github.com/solana-foundation/solana-developer-platform/pull/551)) ([f1efcf1](https://github.com/solana-foundation/solana-developer-platform/commit/f1efcf14e43a5393204757c965f69fe7590db29f))
* **kora:** drop kora terraform + infra + observability (moved to sdp-infra) ([#532](https://github.com/solana-foundation/solana-developer-platform/pull/532)) ([749ab48](https://github.com/solana-foundation/solana-developer-platform/commit/749ab480315c9a156724c4ce4d1e616abf180f28))
* run access custody shard on surfpool local ([#528](https://github.com/solana-foundation/solana-developer-platform/pull/528)) ([8952fc8](https://github.com/solana-foundation/solana-developer-platform/commit/8952fc88b43f6881136909725a94fbc31fbcd107))
* slim Kora live smoke suite ([#524](https://github.com/solana-foundation/solana-developer-platform/pull/524)) ([78241ac](https://github.com/solana-foundation/solana-developer-platform/commit/78241acbed1f1551a8db5f475bc8abfde1531fff))
* run API integration shards on Surfpool ([#518](https://github.com/solana-foundation/solana-developer-platform/pull/518)) ([e08817f](https://github.com/solana-foundation/solana-developer-platform/commit/e08817f7d4ee0f481b70fd5a39e87f1cb72f91f9))
* select surfpool remote rpc ([#516](https://github.com/solana-foundation/solana-developer-platform/pull/516)) ([8853909](https://github.com/solana-foundation/solana-developer-platform/commit/8853909f14194281d9629a3a92476efcaa31b186))

## [0.33.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.32.0...v0.33.0) (2026-06-24)

### Features

* **api:** add recurring payment manual collection ([#511](https://github.com/solana-foundation/solana-developer-platform/pull/511)) ([b24ce27](https://github.com/solana-foundation/solana-developer-platform/commit/b24ce2726b45bc883df65da3b1bf0faf9612ae9d))
* add wallet policy starting profile flow ([#510](https://github.com/solana-foundation/solana-developer-platform/pull/510)) ([3ec18b9](https://github.com/solana-foundation/solana-developer-platform/commit/3ec18b913365332e0b21ab28590010c30417ca09))
* **payments:** add Solana Pay primitives + signed request links ([#513](https://github.com/solana-foundation/solana-developer-platform/pull/513)) ([c0ef0ac](https://github.com/solana-foundation/solana-developer-platform/commit/c0ef0ac0f011d24dd47cbc5c4c3f889309080566))
* **api:** enforce wallet and API key policies server-side ([#485](https://github.com/solana-foundation/solana-developer-platform/pull/485)) ([d92d027](https://github.com/solana-foundation/solana-developer-platform/commit/d92d027f0186c72c3d50103afbca171b1c349d36))
* **payments:** recover recurring activation ([#499](https://github.com/solana-foundation/solana-developer-platform/pull/499)) ([0b2fd0b](https://github.com/solana-foundation/solana-developer-platform/commit/0b2fd0b10a0e798da92e2b2aa4b6fe3822204115))

### Bug Fixes

* **kora:** deploy.sh uses crane, not gcrane ([#508](https://github.com/solana-foundation/solana-developer-platform/pull/508)) ([9c65c88](https://github.com/solana-foundation/solana-developer-platform/commit/9c65c88158e57cfca538be51d400e30b8a63df4b))

### Maintenance

* add Kora Surfpool local harness ([#512](https://github.com/solana-foundation/solana-developer-platform/pull/512)) ([9df3ac6](https://github.com/solana-foundation/solana-developer-platform/commit/9df3ac6aa955ac58422acf3b3c342d4784992464))
* **kora:** pin deploy image to 8249b4a (glibc fix) ([#514](https://github.com/solana-foundation/solana-developer-platform/pull/514)) ([4b4784b](https://github.com/solana-foundation/solana-developer-platform/commit/4b4784b2bc31a57ae7e0f09bfa897ffc99b7f530))
* **kora:** STARTED + SUCCESS/FAILED Slack messages on deploy ([#509](https://github.com/solana-foundation/solana-developer-platform/pull/509)) ([b535501](https://github.com/solana-foundation/solana-developer-platform/commit/b535501bc246d96cdfa74aedc21b57f8430d8211))
* **payments:** remove v1 and paymentsV2 feature flag ([#504](https://github.com/solana-foundation/solana-developer-platform/pull/504)) ([089519a](https://github.com/solana-foundation/solana-developer-platform/commit/089519a689045b5bf73292f3a58d0cfab4e1a540))
* **kora:** pin deploy to immutable :<git-sha> (not :edge) ([#501](https://github.com/solana-foundation/solana-developer-platform/pull/501)) ([ec193ee](https://github.com/solana-foundation/solana-developer-platform/commit/ec193ee2f30a2c04b4bd52a3fb872a4fa1ef1360))

## [0.32.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.31.0...v0.32.0) (2026-06-23)

### Features

* **payments:** payment_requests data layer ([#505](https://github.com/solana-foundation/solana-developer-platform/pull/505)) ([7215859](https://github.com/solana-foundation/solana-developer-platform/commit/72158598b4e2bd241aae9f792efb423060544e70))
* **observability:** SDP Cloud Run observability + Kora SDP cutover ([#496](https://github.com/solana-foundation/solana-developer-platform/pull/496)) ([7106be6](https://github.com/solana-foundation/solana-developer-platform/commit/7106be68db2542ad6cd6c646ade5a4387057a9e6))
* **kora:** deploy by pinned tag, config from Secret Manager, auto devnet→mainnet ([#498](https://github.com/solana-foundation/solana-developer-platform/pull/498)) ([aaa804a](https://github.com/solana-foundation/solana-developer-platform/commit/aaa804aa752a48e6fe05a58bbbb0e5b452244bb2))
* add moneygram credentials to cf workers ([#497](https://github.com/solana-foundation/solana-developer-platform/pull/497)) ([9c7d7c6](https://github.com/solana-foundation/solana-developer-platform/commit/9c7d7c66d693e23cd4dec9e42777ac99bee665d3))
* turn on paymentsv2 feature flag ([#492](https://github.com/solana-foundation/solana-developer-platform/pull/492)) ([aa05a93](https://github.com/solana-foundation/solana-developer-platform/commit/aa05a9360b3f7d8c510356a47d4bbb6bd2fdfc98))
* **payments:** add MoneyGram as an SDP ramps provider ([#491](https://github.com/solana-foundation/solana-developer-platform/pull/491)) ([38ed43c](https://github.com/solana-foundation/solana-developer-platform/commit/38ed43c88672e6ff658ee049b8318ab56c706701))
* set max transferrable amount in the UI for clarity ([#490](https://github.com/solana-foundation/solana-developer-platform/pull/490)) ([4c10f53](https://github.com/solana-foundation/solana-developer-platform/commit/4c10f53850a80b987871727319e76f1bf7a4a1ad))
* **api:** add recurring payment activation ([af7409b](https://github.com/solana-foundation/solana-developer-platform/commit/af7409be995146f04a5842f751c46ee4a5606298))
* **payments:** confirm + cancel ramp transfers from the wizard [PRO-1395] ([#482](https://github.com/solana-foundation/solana-developer-platform/pull/482)) ([8c751d4](https://github.com/solana-foundation/solana-developer-platform/commit/8c751d488f38317c5923d134033fa6f0dc552c99))
* **kora:** move devnet config to the new KMS + Redis structure ([#484](https://github.com/solana-foundation/solana-developer-platform/pull/484)) ([a1a66a0](https://github.com/solana-foundation/solana-developer-platform/commit/a1a66a088422c90f8d1c6f22deab6aeead1d965e))
* **api:** [PRO-1360] scope API key wallet policies ([#480](https://github.com/solana-foundation/solana-developer-platform/pull/480)) ([b5bc6b9](https://github.com/solana-foundation/solana-developer-platform/commit/b5bc6b90b5524c3ee478b8779a4441a1abc36060))
* **skills:** PRO-1390 partner ramp-provider integration skills ([#479](https://github.com/solana-foundation/solana-developer-platform/pull/479)) ([96b3d98](https://github.com/solana-foundation/solana-developer-platform/commit/96b3d988fe32aaab321e3dcacc59d333b2e548e5))
* **api:** [PRO-1359] wallet operation envelope and policy evaluation engine ([#470](https://github.com/solana-foundation/solana-developer-platform/pull/470)) ([7995cc3](https://github.com/solana-foundation/solana-developer-platform/commit/7995cc3c5536db7b076f40f0d58a65d1580be860))
* **kora:** Phase-1: mainnet paymaster infra (Terraform + KMS signer + Doppler deploy) ([#455](https://github.com/solana-foundation/solana-developer-platform/pull/455)) ([d2469b5](https://github.com/solana-foundation/solana-developer-platform/commit/d2469b536af5791dfb633b6120216b4a5e4a3759))
* standardize ramp webhook verification & processing + capture settlement economics ([#478](https://github.com/solana-foundation/solana-developer-platform/pull/478)) ([ae25864](https://github.com/solana-foundation/solana-developer-platform/commit/ae25864875e5aeb9153f44cd8c52f9c438b45d9f))
* **sdp-api:** route BVNK calls through static-egress proxy ([#476](https://github.com/solana-foundation/solana-developer-platform/pull/476)) ([217e4f1](https://github.com/solana-foundation/solana-developer-platform/commit/217e4f1753224aea7ab6f0f575b0999bc13bb8a6))
* **payments:** PRO-1389 redesign on-ramp success screen ([#477](https://github.com/solana-foundation/solana-developer-platform/pull/477)) ([f5888bf](https://github.com/solana-foundation/solana-developer-platform/commit/f5888bfc2dc1a90f0eae7baf13e17742e4f4ca7d))
* **payments:** PRO-1388 wire Lightspark on-ramp estimate ([#475](https://github.com/solana-foundation/solana-developer-platform/pull/475)) ([3e51db1](https://github.com/solana-foundation/solana-developer-platform/commit/3e51db146419151b142a10f23f84c32c8a254bc8))
* **payments:** PRO-1371 gate off-ramp quote on counterparty requirements ([#474](https://github.com/solana-foundation/solana-developer-platform/pull/474)) ([ca5a2d2](https://github.com/solana-foundation/solana-developer-platform/commit/ca5a2d2176f7d28c0bb69c55765345a19d6cd1c0))

### Bug Fixes

* **payments:** isolate MoneyGram SDK DOM to prevent removeChild crash ([#494](https://github.com/solana-foundation/solana-developer-platform/pull/494)) ([8277645](https://github.com/solana-foundation/solana-developer-platform/commit/8277645da6d26fd85f116312a8f6437e9b8cc40c))
* tab highlights ([#489](https://github.com/solana-foundation/solana-developer-platform/pull/489)) ([3c0c3ec](https://github.com/solana-foundation/solana-developer-platform/commit/3c0c3ec54fd7c6bfad089904f409749f45492c7e))
* **web:** [PRO-1396] redirect counterparty not-found to list + branded 404 page ([#481](https://github.com/solana-foundation/solana-developer-platform/pull/481)) ([4c8b7b7](https://github.com/solana-foundation/solana-developer-platform/commit/4c8b7b777d7127a026e33fd9cf14445a30031b72))

### Refactors

* **sdp-api:** remove provisioning from on-ramp quotes ([#471](https://github.com/solana-foundation/solana-developer-platform/pull/471)) ([2c1cf60](https://github.com/solana-foundation/solana-developer-platform/commit/2c1cf602b941458874e61bb38c9fde3eb62c023d))
* **api:** reuse Postgres row helpers ([#468](https://github.com/solana-foundation/solana-developer-platform/pull/468)) ([0d8fc00](https://github.com/solana-foundation/solana-developer-platform/commit/0d8fc00d73caf9a790df84f1d0766000ee5152d5))

### Maintenance

* **ramp-rails:** HOO-678 enforce ramp rails matrix codegen drift ([#503](https://github.com/solana-foundation/solana-developer-platform/pull/503)) ([570e99f](https://github.com/solana-foundation/solana-developer-platform/commit/570e99ff0c17b340ce06062fb29a9fba29f822fb))
* **kora:** GCS state backend + optional WIF creation ([#483](https://github.com/solana-foundation/solana-developer-platform/pull/483)) ([549bb38](https://github.com/solana-foundation/solana-developer-platform/commit/549bb38bcc0fd01a8f36df7131782e5d41dabb69))

### Other Changes

* revert erroneous commit ([#493](https://github.com/solana-foundation/solana-developer-platform/pull/493)) ([1d22deb](https://github.com/solana-foundation/solana-developer-platform/commit/1d22debe0b8ead1b331031f4b1a32cbffea1edb3))

## [0.31.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.30.0...v0.31.0) (2026-06-18)

### Features

* **api:** PRO-1358 policy data model foundations ([#467](https://github.com/solana-foundation/solana-developer-platform/pull/467)) ([449027b](https://github.com/solana-foundation/solana-developer-platform/commit/449027bb234107b724f8bf49e97e71b4383d47bb))
* counterparty requirements advance endpoint + on-ramp onboarding flow ([#456](https://github.com/solana-foundation/solana-developer-platform/pull/456)) ([cc134ad](https://github.com/solana-foundation/solana-developer-platform/commit/cc134adb290a00aa3b5618bb177119ed93b9dd99))

### Bug Fixes

* **sdp-web:** capitalize templates, statuses and operations ([#448](https://github.com/solana-foundation/solana-developer-platform/pull/448)) ([11d149b](https://github.com/solana-foundation/solana-developer-platform/commit/11d149b2d4844f28d8b247c51cd8d8f3d504d217))
* **api-keys:** cap new key permissions to the creator's grant + tidy allowlist guard ([#433](https://github.com/solana-foundation/solana-developer-platform/pull/433)) ([61fea56](https://github.com/solana-foundation/solana-developer-platform/commit/61fea56bc9c6b8efc7cbe843658d8dc1c384a5ab))
* repair local db seed flow for fresh clones ([bb47819](https://github.com/solana-foundation/solana-developer-platform/commit/bb47819891b8ed76ac3a07b4eb98f190d68eb837))

### Refactors

* **api:** transactional email Resend cleanup ([#466](https://github.com/solana-foundation/solana-developer-platform/pull/466)) ([0468ba1](https://github.com/solana-foundation/solana-developer-platform/commit/0468ba1f28f37bd1a62b45fd7c2de59cc22754ce))

### Maintenance

* **deps:** bump the actions group across 1 directory with 2 updates ([#449](https://github.com/solana-foundation/solana-developer-platform/pull/449)) ([6c0963d](https://github.com/solana-foundation/solana-developer-platform/commit/6c0963d0763a5217bc22e17ab7984b0551dc5b15))
* **deps:** bump the minor-patch group across 1 directory with 27 updates ([#461](https://github.com/solana-foundation/solana-developer-platform/pull/461)) ([642c3fc](https://github.com/solana-foundation/solana-developer-platform/commit/642c3fc9a879dc9d2192e0b095bfc3a5f1caecae))
* **deps:** bump hono from 4.12.23 to 4.12.25 ([57ef265](https://github.com/solana-foundation/solana-developer-platform/commit/57ef2654f7b17f5eae5e5870b37a3d06b8b614bb))
* **deps-dev:** bump esbuild from 0.28.0 to 0.28.1 in /apps/sdp-api ([46a47ba](https://github.com/solana-foundation/solana-developer-platform/commit/46a47ba5f27c4d19cb36e5e4613a97f49d3d781e))
* **deps-dev:** bump esbuild from 0.28.0 to 0.28.1 ([76cf01b](https://github.com/solana-foundation/solana-developer-platform/commit/76cf01be9edc6a9f00d1334c212a8ba86334a53b))
* make secret-backed checks fork-aware ([2abfeb5](https://github.com/solana-foundation/solana-developer-platform/commit/2abfeb5a974c5ca7829b8ef9422aad037a2b09bf))

## [0.30.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.29.0...v0.30.0) (2026-06-16)

### Features

* make transactions more descriptive ([#447](https://github.com/solana-foundation/solana-developer-platform/pull/447)) ([991e22d](https://github.com/solana-foundation/solana-developer-platform/commit/991e22d5558f692608d6f4336e9cd95c3578745c))
* **issuance:** host token metadata.json so a URI is no longer required ([#424](https://github.com/solana-foundation/solana-developer-platform/pull/424)) ([8169748](https://github.com/solana-foundation/solana-developer-platform/commit/8169748fccc5b94e73c411e88b13c83a753cd9eb))

## [0.29.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.28.0...v0.29.0) (2026-06-15)

### Features

* **sdp-web, sdp-docs, sdp-api:** HOO-473 - Unify amount fields across Web, Docs, and API to use decimals ([#435](https://github.com/solana-foundation/solana-developer-platform/pull/435)) ([fce66f8](https://github.com/solana-foundation/solana-developer-platform/commit/fce66f83eca743a66fe0a68371d5ce174f1819cd))
* **sdp-web:** HOO-579 Show token names instead of addresses ([#438](https://github.com/solana-foundation/solana-developer-platform/pull/438)) ([86fc654](https://github.com/solana-foundation/solana-developer-platform/commit/86fc654901ff6db029bf4eef3b53d6a2e166e1d4))
* add in estimation endpoint through quote + estimate for BVNK ([#446](https://github.com/solana-foundation/solana-developer-platform/pull/446)) ([655b4e1](https://github.com/solana-foundation/solana-developer-platform/commit/655b4e1e0bf9e85660b9d73dbaba4f3721e9a470))
* **counterparty:** autocomplete addresses with Google Places ([#439](https://github.com/solana-foundation/solana-developer-platform/pull/439)) ([0e39798](https://github.com/solana-foundation/solana-developer-platform/commit/0e3979827e7cdaa27bb13e80221bf70f18fd56d7))
* **ramps:** show recent transaction history for the selected counterparty ([#437](https://github.com/solana-foundation/solana-developer-platform/pull/437)) ([05f0c28](https://github.com/solana-foundation/solana-developer-platform/commit/05f0c2852f701050d570a0f81a6dc54e3cdaead2))
* **ramps:** lightspark off-ramp via payout requirements and realtime-funded quotes ([#434](https://github.com/solana-foundation/solana-developer-platform/pull/434)) ([2e02ffb](https://github.com/solana-foundation/solana-developer-platform/commit/2e02ffbec8dde2cd69a7def35aead2d0c7ce58eb))
* **self-hosted:** encode the custody key as base64 in the configurator ([#430](https://github.com/solana-foundation/solana-developer-platform/pull/430)) ([855fc2c](https://github.com/solana-foundation/solana-developer-platform/commit/855fc2c863126cccf4c6f5f910fd0eb786e1fd07))
* **self-hosted:** cover the full wallet path in the nightly smoke ([#429](https://github.com/solana-foundation/solana-developer-platform/pull/429)) ([77b31db](https://github.com/solana-foundation/solana-developer-platform/commit/77b31dbef98b410d7389d69757c14e3e44adc5f2))

### Bug Fixes

* **places:** harden Google error parsing and session token rotation ([#441](https://github.com/solana-foundation/solana-developer-platform/pull/441)) ([a001faf](https://github.com/solana-foundation/solana-developer-platform/commit/a001faf923f31b5be52fc958ff97f6e3a12ce284))

### Documentation

* add self-hosted devnet onboarding ([#436](https://github.com/solana-foundation/solana-developer-platform/pull/436)) ([6bf27f8](https://github.com/solana-foundation/solana-developer-platform/commit/6bf27f8c51c7977a86039a8a46e2ee6b4fd13f62))

### Maintenance

* rename missingApiKeys to avoid CodeQL clear-text-logging false positive ([#440](https://github.com/solana-foundation/solana-developer-platform/pull/440)) ([8f1beb7](https://github.com/solana-foundation/solana-developer-platform/commit/8f1beb732c124c4b5c834390e34829b389c0930e))
* refactor ramps to use correct utils and have cleaner code separation for requirements for api ([#432](https://github.com/solana-foundation/solana-developer-platform/pull/432)) ([ef892ab](https://github.com/solana-foundation/solana-developer-platform/commit/ef892abcedf66e359ab9e42dc048ae331a65ce4e))

### Other Changes

* fix dfns wallet key reuse ([#451](https://github.com/solana-foundation/solana-developer-platform/pull/451)) ([e922be2](https://github.com/solana-foundation/solana-developer-platform/commit/e922be2a5e0fbc44053bce00c0f33be407924d9f))

## [0.28.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.27.0...v0.28.0) (2026-06-10)

### Features

* **ramps:** provider-driven counterparty requirements + JIT KYC passthrough [PRO-1305] ([#423](https://github.com/solana-foundation/solana-developer-platform/pull/423)) ([7fe605d](https://github.com/solana-foundation/solana-developer-platform/commit/7fe605d9f6f671d783517eef7c0d09b2ebe87dc8))

### Bug Fixes

* remove reserved claim "sub" from clerk jwt template ([#421](https://github.com/solana-foundation/solana-developer-platform/pull/421)) ([00ff2f1](https://github.com/solana-foundation/solana-developer-platform/commit/00ff2f1ee3d9ee45edb69cb74b750f70c3fc1391))

### Documentation

* **sdp-docs:** add Issue a Regulated Stablecoin tutorial ([#319](https://github.com/solana-foundation/solana-developer-platform/pull/319)) ([93d260a](https://github.com/solana-foundation/solana-developer-platform/commit/93d260a68b8b37c78e5dcaa96e8dd67bd935901d))
* **sdp-docs:** add Tokenize a Treasury Fund tutorial ([e682783](https://github.com/solana-foundation/solana-developer-platform/commit/e68278357d5454b7d70a3082ec2a5858df4982ae))

### Maintenance

* **deps:** bump the actions group across 1 directory with 3 updates ([#426](https://github.com/solana-foundation/solana-developer-platform/pull/426)) ([85c2535](https://github.com/solana-foundation/solana-developer-platform/commit/85c2535bec671949287b72d35c70d87b8ade5717))
* **deps:** bump the minor-patch group with 22 updates ([#417](https://github.com/solana-foundation/solana-developer-platform/pull/417)) ([5b9c96c](https://github.com/solana-foundation/solana-developer-platform/commit/5b9c96ce395581df0607088753ab5588c280bef3))
* **deps:** bump @solana-program/system ([#416](https://github.com/solana-foundation/solana-developer-platform/pull/416)) ([65dc1e5](https://github.com/solana-foundation/solana-developer-platform/commit/65dc1e568a696b24db81dcd8f382049975b09e4f))

## [0.27.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.26.0...v0.27.0) (2026-06-09)

### Features

* **self-hosted:** publish env template as default.env.example ([#425](https://github.com/solana-foundation/solana-developer-platform/pull/425)) ([21d9ccb](https://github.com/solana-foundation/solana-developer-platform/commit/21d9ccb9b35dc76f0b4252650a4172e4a608cb98))
* **sdp-web:** HOO-491 Surface why mint/burn is disabled in token modal ([#403](https://github.com/solana-foundation/solana-developer-platform/pull/403)) ([8107db8](https://github.com/solana-foundation/solana-developer-platform/commit/8107db8065fe425102a40070540bcd67b4dd8198))
* HOO-520 self-hosting docs section + .env configurator optimization ([#410](https://github.com/solana-foundation/solana-developer-platform/pull/410)) ([272265f](https://github.com/solana-foundation/solana-developer-platform/commit/272265f173cd1cf5bf2e2b5ca864d58c4897b4b2))
* **payments:** add recurring payment records API [PRO-1294] ([#415](https://github.com/solana-foundation/solana-developer-platform/pull/415)) ([8310f95](https://github.com/solana-foundation/solana-developer-platform/commit/8310f9539cd347db7b2e5520120886f53bdfea7d))

### Bug Fixes

* ensure bvnk ui instruction comes from backend only ([#418](https://github.com/solana-foundation/solana-developer-platform/pull/418)) ([4422f3b](https://github.com/solana-foundation/solana-developer-platform/commit/4422f3bdf340ff7b58349b0ec5866df81e797f8c))

### Maintenance

* **self-hosted:** HOO-522 nightly smoke test on clean Ubuntu ([#422](https://github.com/solana-foundation/solana-developer-platform/pull/422)) ([2c095b1](https://github.com/solana-foundation/solana-developer-platform/commit/2c095b13b0b680272969c6af6cf04e7bbde70e88))
* **deps:** bump the actions group with 6 updates ([#395](https://github.com/solana-foundation/solana-developer-platform/pull/395)) ([b944ba3](https://github.com/solana-foundation/solana-developer-platform/commit/b944ba3923ea0c1d2e347d66e5d1b1b2475b4abf))

## [0.26.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.25.0...v0.26.0) (2026-06-05)

### Features

* transaction reconciliation and transaction history ([#413](https://github.com/solana-foundation/solana-developer-platform/pull/413)) ([9bc06d0](https://github.com/solana-foundation/solana-developer-platform/commit/9bc06d0e937f4a6d9d3816242116877b1511546f))
* add Payments v2 dashboard cookie toggle ([#412](https://github.com/solana-foundation/solana-developer-platform/pull/412)) ([71a86f1](https://github.com/solana-foundation/solana-developer-platform/commit/71a86f1e73a4a09e5542ddbc281a232620067710))
* add in estimates for on/offramp ([#411](https://github.com/solana-foundation/solana-developer-platform/pull/411)) ([9ec2610](https://github.com/solana-foundation/solana-developer-platform/commit/9ec2610b0bb199616a4a975941b8533c38ef4c8c))
* add Solana subscription primitives ([#406](https://github.com/solana-foundation/solana-developer-platform/pull/406)) ([cbd77f1](https://github.com/solana-foundation/solana-developer-platform/commit/cbd77f17c1c359af36a24dc87110a654ebd8bcf6))
* add counterparty crypto-wallet accounts ([#405](https://github.com/solana-foundation/solana-developer-platform/pull/405)) ([acfd833](https://github.com/solana-foundation/solana-developer-platform/commit/acfd83308edb8e868f5d8acc48c983367fd63e07))
* **onramp:** BVNK fiat→crypto on-ramp with KYC onboarding + verification webhooks ([#404](https://github.com/solana-foundation/solana-developer-platform/pull/404)) ([627eaa5](https://github.com/solana-foundation/solana-developer-platform/commit/627eaa57fa64e6ab365aee3e083eaf56f39fbdf5))
* onchain transfers in payments v2 deposit/pay flows ([#401](https://github.com/solana-foundation/solana-developer-platform/pull/401)) ([00f21c2](https://github.com/solana-foundation/solana-developer-platform/commit/00f21c2c09461549459a2a347bb733f9793eaa4a))

## [0.25.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.24.0...v0.25.0) (2026-06-03)

### Features

* HOO-519 bootstrap install script for self-hosted deployments ([#394](https://github.com/solana-foundation/solana-developer-platform/pull/394)) ([57febae](https://github.com/solana-foundation/solana-developer-platform/commit/57febae5dc7e63c2185403f300425747bfdc44a8))
* add Utila custody signer ([#386](https://github.com/solana-foundation/solana-developer-platform/pull/386)) ([bef8bf8](https://github.com/solana-foundation/solana-developer-platform/commit/bef8bf8633ae1a213f2d2480c51ac103e66b7fe9))
* **counterparty:** payment accounts CRUD + manage page ([#399](https://github.com/solana-foundation/solana-developer-platform/pull/399)) ([adf948d](https://github.com/solana-foundation/solana-developer-platform/commit/adf948d8e9282def8851f621a334be5670eb9cc2))
* cleanup payments for sdp-api ([#397](https://github.com/solana-foundation/solana-developer-platform/pull/397)) ([a085037](https://github.com/solana-foundation/solana-developer-platform/commit/a08503712e8dd32c2888d3305bd345a0ec846779))
* **sdp-api:** Kora sponsor sRFC-37 token deployment ([#387](https://github.com/solana-foundation/solana-developer-platform/pull/387)) ([e63c2bb](https://github.com/solana-foundation/solana-developer-platform/commit/e63c2bbb482fd9183bedc928f19df90efcbede77))

### Documentation

* add self-hosted co-signer hosting guidance ([#390](https://github.com/solana-foundation/solana-developer-platform/pull/390)) ([6b613da](https://github.com/solana-foundation/solana-developer-platform/commit/6b613da4b0397141f97ff9348d47079d6377b7a6))

### Maintenance

* rearrange ramps file structure and also just scaffold moonpay … ([#396](https://github.com/solana-foundation/solana-developer-platform/pull/396)) ([35b6423](https://github.com/solana-foundation/solana-developer-platform/commit/35b64235fc36135e4100fa8219c40014a7291b51))

## [0.24.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.23.0...v0.24.0) (2026-06-02)

### Features

* HOO-600 support plugins in createApp and extensible env fallback keys ([#389](https://github.com/solana-foundation/solana-developer-platform/pull/389)) ([468349e](https://github.com/solana-foundation/solana-developer-platform/commit/468349e2661ef012bbed5efa6b66da87e505cacf))
* add in webhook processing ([#388](https://github.com/solana-foundation/solana-developer-platform/pull/388)) ([b6f480e](https://github.com/solana-foundation/solana-developer-platform/commit/b6f480ec606eccf5c63dffeaed63cfd251b6ba39))
* configure onramp base ([#385](https://github.com/solana-foundation/solana-developer-platform/pull/385)) ([1e61b6c](https://github.com/solana-foundation/solana-developer-platform/commit/1e61b6c446109c883c432cfbb182c5c4ba134431))
* HOO-521 self-hosted .env configurator (docs page + CLI) ([#379](https://github.com/solana-foundation/solana-developer-platform/pull/379)) ([e66e1ff](https://github.com/solana-foundation/solana-developer-platform/commit/e66e1ff2543e7fc5727661446c9ed5b48b259cbc))
* add in counterparty dropdown selection ([#378](https://github.com/solana-foundation/solana-developer-platform/pull/378)) ([e1247e4](https://github.com/solana-foundation/solana-developer-platform/commit/e1247e4a8df8109d1eaa2ea809785b81a62033ad))
* HOO-524 CD pipeline + self-hosted runtime-configurable images ([#373](https://github.com/solana-foundation/solana-developer-platform/pull/373)) ([cb1e6ac](https://github.com/solana-foundation/solana-developer-platform/commit/cb1e6acaab42edb7d8ef791158fd53b449a9b8b0))
* payments onramp v2 provider discovery ([#374](https://github.com/solana-foundation/solana-developer-platform/pull/374)) ([4c50b71](https://github.com/solana-foundation/solana-developer-platform/commit/4c50b71e9bd98b206aedbfa29232a87bbcc2dfe6))

### Bug Fixes

* batch Cloudflare Worker secret uploads ([#391](https://github.com/solana-foundation/solana-developer-platform/pull/391)) ([21f17bc](https://github.com/solana-foundation/solana-developer-platform/commit/21f17bc3ae5d9654060006a0e91ee5016a8b9262))
* HOO-585 enforce project boundary in token reads and project scope ([#375](https://github.com/solana-foundation/solana-developer-platform/pull/375)) ([d2da9f3](https://github.com/solana-foundation/solana-developer-platform/commit/d2da9f3cde773134e512626a1fef5578bd2e3c21))
* **sdp-api:** HOO-461 Auto-add mint destinations to on-chain allowlist ([#317](https://github.com/solana-foundation/solana-developer-platform/pull/317)) ([29bfd4a](https://github.com/solana-foundation/solana-developer-platform/commit/29bfd4a4b2cb0e1fa5652607c4b647d759fdba99))

### Maintenance

* **deps:** bump the minor-patch group across 1 directory with 21 updates ([#381](https://github.com/solana-foundation/solana-developer-platform/pull/381)) ([0a75c68](https://github.com/solana-foundation/solana-developer-platform/commit/0a75c684ba42e2ad2188d5beb93ab5853de33399))
* **deps-dev:** bump @testcontainers/redis from 11.14.0 to 12.0.0 ([#384](https://github.com/solana-foundation/solana-developer-platform/pull/384)) ([2a60fde](https://github.com/solana-foundation/solana-developer-platform/commit/2a60fdec50b34c769cf736bb48038cf6e2959ae3))
* **deps-dev:** bump @testcontainers/postgresql from 11.14.0 to 12.0.0 ([#383](https://github.com/solana-foundation/solana-developer-platform/pull/383)) ([c95f8e0](https://github.com/solana-foundation/solana-developer-platform/commit/c95f8e07882d281e330734d0a57172d4c7ffbab6))
* **deps-dev:** bump testcontainers from 11.14.0 to 12.0.0 ([#382](https://github.com/solana-foundation/solana-developer-platform/pull/382)) ([ef06e18](https://github.com/solana-foundation/solana-developer-platform/commit/ef06e181e2a0fa39107e0dfdaedec5e7610b244e))
* **deps:** bump @solana-program/system in the solana group ([#380](https://github.com/solana-foundation/solana-developer-platform/pull/380)) ([85679aa](https://github.com/solana-foundation/solana-developer-platform/commit/85679aa30fbc23728be4fa410ab3be16664fed7e))

## [0.23.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.22.0...v0.23.0) (2026-05-29)

### Features

* enable pay/deposit routes behind FF ([#371](https://github.com/solana-foundation/solana-developer-platform/pull/371)) ([0255378](https://github.com/solana-foundation/solana-developer-platform/commit/02553789528098241c4ae14f603b516db6e8711d))
* ramps provider support currency unified support ([#370](https://github.com/solana-foundation/solana-developer-platform/pull/370)) ([7184d0f](https://github.com/solana-foundation/solana-developer-platform/commit/7184d0fe92ce36baffb7f62e9895db5d28bf24ed))

### Bug Fixes

* ensure users cannot enter production mode ([#368](https://github.com/solana-foundation/solana-developer-platform/pull/368)) ([19347ac](https://github.com/solana-foundation/solana-developer-platform/commit/19347acd4e311520783a86e1b2dfdbac0feb7d5a))

### Documentation

* Redesign/docs platform solana com ([#313](https://github.com/solana-foundation/solana-developer-platform/pull/313)) ([d9e0c91](https://github.com/solana-foundation/solana-developer-platform/commit/d9e0c9127e84ed0de14bd677ad24db2c8df06e81))

## [0.22.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.21.0...v0.22.0) (2026-05-28)

### Features

* hide payments submenu behind flag ([#367](https://github.com/solana-foundation/solana-developer-platform/pull/367)) ([42a7703](https://github.com/solana-foundation/solana-developer-platform/commit/42a77031829c90999c5e91fc637c174bc70f56c5))
* HOO-554 Simplify wallet provider selection ([#330](https://github.com/solana-foundation/solana-developer-platform/pull/330)) ([bf00393](https://github.com/solana-foundation/solana-developer-platform/commit/bf00393fe6b60fbf1aea5059dd788c651a5cb6d6))
* HOO-517 node-mode scripts + docker secrets export ([#363](https://github.com/solana-foundation/solana-developer-platform/pull/363)) ([cc8fc84](https://github.com/solana-foundation/solana-developer-platform/commit/cc8fc841101452b627a3a88047c95444e2bcefc4))
* model counterparty accounts ([#365](https://github.com/solana-foundation/solana-developer-platform/pull/365)) ([8a35b15](https://github.com/solana-foundation/solana-developer-platform/commit/8a35b150eb5a685b912d7275ab6e3f60b5eabea0))
* add base MagicBlock private transfers API ([#357](https://github.com/solana-foundation/solana-developer-platform/pull/357)) ([6939e75](https://github.com/solana-foundation/solana-developer-platform/commit/6939e75ad19c24c4857c4c1ab9117b581e364b3e))
* **ci:** HOO-518 docker_build_web smoke + GHA layer cache ([#361](https://github.com/solana-foundation/solana-developer-platform/pull/361)) ([d5ef0de](https://github.com/solana-foundation/solana-developer-platform/commit/d5ef0de058fa49b7d2a5a5c36b59b255907d06a8))
* **sdp-api:** HOO-516 vitest pool split + integration env decoupling ([#356](https://github.com/solana-foundation/solana-developer-platform/pull/356)) ([550a698](https://github.com/solana-foundation/solana-developer-platform/commit/550a69818ff2d270bfc982e6bc0c66b6c53552d3))

### Bug Fixes

* sponsor MagicBlock gasless transfers with Kora ([#366](https://github.com/solana-foundation/solana-developer-platform/pull/366)) ([58f52ca](https://github.com/solana-foundation/solana-developer-platform/commit/58f52cac6c48dce04859edbc1e6caf89493a3315))
* dashboard loading boundary to use suspense component ([#364](https://github.com/solana-foundation/solana-developer-platform/pull/364)) ([e62e162](https://github.com/solana-foundation/solana-developer-platform/commit/e62e1620d0d783bb3039227cc37b75bc156267be))
* environment and project boundary ([#362](https://github.com/solana-foundation/solana-developer-platform/pull/362)) ([0b668d5](https://github.com/solana-foundation/solana-developer-platform/commit/0b668d5b65a24161360a9c6f282cee9074d0d5d0))

### Other Changes

* Update wallet listing and card metadata UX ([#360](https://github.com/solana-foundation/solana-developer-platform/pull/360)) ([2e57806](https://github.com/solana-foundation/solana-developer-platform/commit/2e5780630d437ea61b2f79cdd757fbce4df22569))

## [0.21.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.20.0...v0.21.0) (2026-05-26)

### Features

* **pro-1222:** counterparty management page ([#354](https://github.com/solana-foundation/solana-developer-platform/pull/354)) ([aff317c](https://github.com/solana-foundation/solana-developer-platform/commit/aff317c34559e9a3f39018932dcdd90ff49f315f))
* **pro-1250:** add in counterparty openapi schema ([#348](https://github.com/solana-foundation/solana-developer-platform/pull/348)) ([0524ec4](https://github.com/solana-foundation/solana-developer-platform/commit/0524ec43e95cfef5aec960315efd9649538c355e))
* HOO-515 docker compose for local dev + CI smoke ([#349](https://github.com/solana-foundation/solana-developer-platform/pull/349)) ([d0a8a08](https://github.com/solana-foundation/solana-developer-platform/commit/d0a8a08003a5e16fac24bd3b6212b29d87745024))
* **types:** model MagicBlock private transfer routing ([#347](https://github.com/solana-foundation/solana-developer-platform/pull/347)) ([f9bde8b](https://github.com/solana-foundation/solana-developer-platform/commit/f9bde8bc84c51fa5924f0ce54d255b6ccc70d399))
* **pro-1219:** adding crud endpoints for counterparty ([#338](https://github.com/solana-foundation/solana-developer-platform/pull/338)) ([81c64b4](https://github.com/solana-foundation/solana-developer-platform/commit/81c64b49b18d6f8e660f1dfe41c75b7196bdf991))
* **sdp-docs:** HOO-514 Dockerfile + CI smoke build ([#346](https://github.com/solana-foundation/solana-developer-platform/pull/346)) ([07c579b](https://github.com/solana-foundation/solana-developer-platform/commit/07c579b6247fcd54fe79ac4ea7414d2597f68203))

### Documentation

* HOO-439 update solana payment docs ([#305](https://github.com/solana-foundation/solana-developer-platform/pull/305)) ([dc2c997](https://github.com/solana-foundation/solana-developer-platform/commit/dc2c9971dc7ccbeafa025409656a77f311e5215b))

### Maintenance

* **deps:** bump the minor-patch group across 1 directory with 31 updates ([#353](https://github.com/solana-foundation/solana-developer-platform/pull/353)) ([eaf4543](https://github.com/solana-foundation/solana-developer-platform/commit/eaf4543623233f8929868bb128ff6c546017d4a2))
* **deps:** bump @hono/node-server from 1.19.14 to 2.0.2 ([d6aa61f](https://github.com/solana-foundation/solana-developer-platform/commit/d6aa61f17440f8379b7573ccfe37861e571c6ec0))
* **deps:** bump fumadocs-mdx from 14.3.2 to 15.0.6 ([134576c](https://github.com/solana-foundation/solana-developer-platform/commit/134576ce3e10b4953a8442a3d3d8f66e331fd991))
* **deps:** bump the actions group with 2 updates ([7b9f5cb](https://github.com/solana-foundation/solana-developer-platform/commit/7b9f5cb97507cfecb69e3171720861637e4f6986))
* **deps:** align Dependabot cooldown with pnpm age guard ([#337](https://github.com/solana-foundation/solana-developer-platform/pull/337)) ([4520cec](https://github.com/solana-foundation/solana-developer-platform/commit/4520cecac0de13ae81b38d4aaa858c378505e882))

### Other Changes

* Allow MagicBlock program in Kora config ([#355](https://github.com/solana-foundation/solana-developer-platform/pull/355)) ([bb29c33](https://github.com/solana-foundation/solana-developer-platform/commit/bb29c331d681e91b4deaa598640de040430364cf))

## [0.20.0](https://github.com/solana-foundation/solana-developer-platform/releases/tag/v0.20.0) (2026-05-22)

### Features

* **pro-1218:** counterparty model migration on database ([#331](https://github.com/solana-foundation/solana-developer-platform/pull/331)) ([8f99178](https://github.com/solana-foundation/solana-developer-platform/commit/8f99178d34119a5d4f87d5a4919b4d94a86700d9))
* **sdp-api:** HOO-512 Node Dockerfile + CI smoke build ([#329](https://github.com/solana-foundation/solana-developer-platform/pull/329)) ([7f32be8](https://github.com/solana-foundation/solana-developer-platform/commit/7f32be8bc4f9390ef6853e82fa9690cc42111527))
* **sdp-api:** HOO-511 Node.js entrypoint (server.ts) ([#327](https://github.com/solana-foundation/solana-developer-platform/pull/327)) ([b75f7a1](https://github.com/solana-foundation/solana-developer-platform/commit/b75f7a1a4fb681c161e5f606f77e376d9f012f09))
* **sdp-api:** HOO-510 RedisKVStore for Node runtime ([#318](https://github.com/solana-foundation/solana-developer-platform/pull/318)) ([2154ae2](https://github.com/solana-foundation/solana-developer-platform/commit/2154ae2702b1c092459041c02754f650985ba0b0))
* **pro-1202:** add test mode indicator and toggle ([#315](https://github.com/solana-foundation/solana-developer-platform/pull/315)) ([6b41f01](https://github.com/solana-foundation/solana-developer-platform/commit/6b41f017541e869dfb5b021fccb3a07ea7a6bb60))
* **sdp-web:** HOO-513 Dockerfile + Next.js standalone output ([#316](https://github.com/solana-foundation/solana-developer-platform/pull/316)) ([9f41f80](https://github.com/solana-foundation/solana-developer-platform/commit/9f41f80fdaf4bb75be522340c31cb56363ed7aa1))
* HOO-486 Add issuance transactions to wallet activity ([#302](https://github.com/solana-foundation/solana-developer-platform/pull/302)) ([bbe2cd1](https://github.com/solana-foundation/solana-developer-platform/commit/bbe2cd1cf3603a97ed07583d45030aab54a97b87))
* **sdp-web:** HOO-490 expose tokenId and token selector in issuance API playground ([#295](https://github.com/solana-foundation/solana-developer-platform/pull/295)) ([2994b5d](https://github.com/solana-foundation/solana-developer-platform/commit/2994b5ddd4cacbb15337314555c30a22aa7a9895))

### Bug Fixes

* onramp flow for lightspark ([#321](https://github.com/solana-foundation/solana-developer-platform/pull/321)) ([a2e8a83](https://github.com/solana-foundation/solana-developer-platform/commit/a2e8a8383c0ceb50adf11fe3003c446ff9110f0e))
* allow sandbox configuration for all ramps providers ([#308](https://github.com/solana-foundation/solana-developer-platform/pull/308)) ([fa440d5](https://github.com/solana-foundation/solana-developer-platform/commit/fa440d539c1de2c299412d47f67a76dc98068a28))
* **sdp-api:** HOO-507 harden NodeBackgroundRunner for SIGTERM drain ([#304](https://github.com/solana-foundation/solana-developer-platform/pull/304)) ([18e503b](https://github.com/solana-foundation/solana-developer-platform/commit/18e503bc96528e52a450f166bf759b805bbdd95d))
* Clear and refetch wallet data when switching organizations ([#306](https://github.com/solana-foundation/solana-developer-platform/pull/306)) ([76ead79](https://github.com/solana-foundation/solana-developer-platform/commit/76ead7922ef9ad67546949db0e535f5f6cc007b9))

### Documentation

* add concise oss onboarding ([1070078](https://github.com/solana-foundation/solana-developer-platform/commit/107007870f93c05d0e34c224b97adf338abe73e9))
* simplify public readme ([3a65cfc](https://github.com/solana-foundation/solana-developer-platform/commit/3a65cfc0271287200107e9ae8c7a7a69d9148a1e))

### Refactors

* **sdp-api:** HOO-509 split index.ts → app.ts + extract cron function ([#312](https://github.com/solana-foundation/solana-developer-platform/pull/312)) ([8c1c165](https://github.com/solana-foundation/solana-developer-platform/commit/8c1c16559761169a0fc0e53c483bfa0cd6926c21))
* **sdp-api:** HOO-508 unify Sentry across runtimes via observability module ([#307](https://github.com/solana-foundation/solana-developer-platform/pull/307)) ([88110ea](https://github.com/solana-foundation/solana-developer-platform/commit/88110ea291cc6c578a9a2c501eea870d2474acc1))
* **sdp-api:** HOO-506 KVStore interface + WorkersKVStore implementation ([#300](https://github.com/solana-foundation/solana-developer-platform/pull/300)) ([e84cf7e](https://github.com/solana-foundation/solana-developer-platform/commit/e84cf7ea9c8c39f573e7d9e732582df8c26a60e4))
* **sdp-api:** HOO-505 make CF bindings optional in TypeScript ([#296](https://github.com/solana-foundation/solana-developer-platform/pull/296)) ([305f2a9](https://github.com/solana-foundation/solana-developer-platform/commit/305f2a919578e4de8948a58b9db6b25dd151383d))

### Maintenance

* **compliance:** clean up compliance schemas ([#303](https://github.com/solana-foundation/solana-developer-platform/pull/303)) ([6d7cd0f](https://github.com/solana-foundation/solana-developer-platform/commit/6d7cd0f7e6b4a75b457332ef7a748522bec45d2b))
* **sdp-api:** clean up openapi types for payments ([#301](https://github.com/solana-foundation/solana-developer-platform/pull/301)) ([14ade4c](https://github.com/solana-foundation/solana-developer-platform/commit/14ade4ca7a3f9b71cb19c5b0f0a1fa0b956aae9a))
* **main:** upgrade Next to 16.2.6 ([#299](https://github.com/solana-foundation/solana-developer-platform/pull/299)) ([e905650](https://github.com/solana-foundation/solana-developer-platform/commit/e905650defc4c7244abb9d296bdb8287d0c18cce))
* enforce pnpm release age gate ([#297](https://github.com/solana-foundation/solana-developer-platform/pull/297)) ([fb6b462](https://github.com/solana-foundation/solana-developer-platform/commit/fb6b462d667517372123c2a2518d1a5f8a8af71d))
* initial open source snapshot ([ec00280](https://github.com/solana-foundation/solana-developer-platform/commit/ec00280bdbec28f2947dcebf771dd44f4afdb559))

## [0.19.4](https://github.com/solana-foundation/solana-developer-platform/compare/v0.19.3...v0.19.4) (2026-05-09)

### Maintenance

* **deps:** bump the minor-patch group across 1 directory with 8 updates ([#286](https://github.com/solana-foundation/solana-developer-platform/pull/286)) ([c2a2c15](https://github.com/solana-foundation/solana-developer-platform/commit/c2a2c15690d2270ea84968bdd94b26422318cd0b))

## [0.19.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.19.2...v0.19.3) (2026-05-09)

### Bug Fixes

* **kora:** allow sRFC-37 programs ([#277](https://github.com/solana-foundation/solana-developer-platform/pull/277)) ([fd354c4](https://github.com/solana-foundation/solana-developer-platform/commit/fd354c4f4def9c77acbe5e9070a8e2deff50dd48))

### Maintenance

* **deps:** bump fast-uri from 3.1.0 to 3.1.2 ([#285](https://github.com/solana-foundation/solana-developer-platform/pull/285)) ([508d90d](https://github.com/solana-foundation/solana-developer-platform/commit/508d90db850a3ced6b8008cc2de5a1d04872e1b1))
* **deps:** bundle Dependabot updates ([#282](https://github.com/solana-foundation/solana-developer-platform/pull/282)) ([1e0e6c4](https://github.com/solana-foundation/solana-developer-platform/commit/1e0e6c49a9cae1484ae56a48564130262462c062))

## [0.19.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.19.1...v0.19.2) (2026-05-08)

### Bug Fixes

* HOO-460 support denylist for security tokens ([#267](https://github.com/solana-foundation/solana-developer-platform/pull/267)) ([5facd5c](https://github.com/solana-foundation/solana-developer-platform/commit/5facd5c25e2b4bca455face40b3f073840abf321))

### Other Changes

* Remove stale D1 mentions ([#273](https://github.com/solana-foundation/solana-developer-platform/pull/273)) ([7ee81e8](https://github.com/solana-foundation/solana-developer-platform/commit/7ee81e83c935049c01207cebddf3de084eed8c0a))

## [0.19.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.19.0...v0.19.1) (2026-05-06)

### Maintenance

* **sdp-api:** isolate test DB via TEST_DATABASE_URL and miniflare hyperdrives ([#270](https://github.com/solana-foundation/solana-developer-platform/pull/270)) ([4a4434a](https://github.com/solana-foundation/solana-developer-platform/commit/4a4434a6dae88db2ad501ec094ff97e1324bd51c))

## [0.19.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.8...v0.19.0) (2026-05-05)

### Features

* use stable layout when transitioning ([#268](https://github.com/solana-foundation/solana-developer-platform/pull/268)) ([4140375](https://github.com/solana-foundation/solana-developer-platform/commit/41403752ade9d9378f7908409e8d5b5388cd3b23))
* API Debug Mode for local/staging development ([#263](https://github.com/solana-foundation/solana-developer-platform/pull/263)) ([4806df7](https://github.com/solana-foundation/solana-developer-platform/commit/4806df746a9f742be8f2a40fbfec8be5aae91951))

### Refactors

* add domain operation modules ([#261](https://github.com/solana-foundation/solana-developer-platform/pull/261)) ([c6c7e9d](https://github.com/solana-foundation/solana-developer-platform/commit/c6c7e9dd9fc19388c931a1150f0a93a764ef7ddb))
* add token operation module ([#258](https://github.com/solana-foundation/solana-developer-platform/pull/258)) ([1607bf8](https://github.com/solana-foundation/solana-developer-platform/commit/1607bf8d9987c13fdf349bf10fb5639225d2d58d))

## [0.18.8](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.7...v0.18.8) (2026-05-01)

### Other Changes

* Refactor provider availability module ([#257](https://github.com/solana-foundation/solana-developer-platform/pull/257)) ([ae99963](https://github.com/solana-foundation/solana-developer-platform/commit/ae99963342d8bf3cf769d75aa47ea17e5aaae09c))

## [0.18.7](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.6...v0.18.7) (2026-05-01)

### Other Changes

* fix provider onboarding pdf rewrites ([#255](https://github.com/solana-foundation/solana-developer-platform/pull/255)) ([79d6eae](https://github.com/solana-foundation/solana-developer-platform/commit/79d6eaea4d4ffe739272eb2a928078291526b99f))

## [0.18.6](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.5...v0.18.6) (2026-04-30)

### Bug Fixes

* improve Mint/Burn modal dismissal ([#251](https://github.com/solana-foundation/solana-developer-platform/pull/251)) ([bfd9cd7](https://github.com/solana-foundation/solana-developer-platform/commit/bfd9cd73388589393e73196b7314ad2d61120e51))
* allow ecosystem clerk redirects ([#252](https://github.com/solana-foundation/solana-developer-platform/pull/252)) ([2fd3b76](https://github.com/solana-foundation/solana-developer-platform/commit/2fd3b762ff4c3bed92a226bd38dbd3a15ce79acc))

### Maintenance

* **deps:** bump @clerk/nextjs from 7.2.3 to 7.2.4 in /apps/sdp-web ([#247](https://github.com/solana-foundation/solana-developer-platform/pull/247)) ([eb7a405](https://github.com/solana-foundation/solana-developer-platform/commit/eb7a40529b5f4edeebadd42468f02ab38ab7272b))
* **deps-dev:** bump @clerk/backend from 3.2.13 to 3.2.14 ([#250](https://github.com/solana-foundation/solana-developer-platform/pull/250)) ([765b6e8](https://github.com/solana-foundation/solana-developer-platform/commit/765b6e89bc0ab0a997603951bcfc8ada1966d83a))

## [0.18.5](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.4...v0.18.5) (2026-04-30)

### Documentation

* update infrastructure provider onboarding ([#244](https://github.com/solana-foundation/solana-developer-platform/pull/244)) ([39dd66d](https://github.com/solana-foundation/solana-developer-platform/commit/39dd66d37a650ea4c022294b80518090f07f2acb))

## [0.18.4](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.3...v0.18.4) (2026-04-29)

### Bug Fixes

* round robin faucet and align action toasts ([#243](https://github.com/solana-foundation/solana-developer-platform/pull/243)) ([f320d66](https://github.com/solana-foundation/solana-developer-platform/commit/f320d6632cf34de2afb64b3213882e358bcb936d))

## [0.18.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.2...v0.18.3) (2026-04-29)

### Bug Fixes

* **api:** render Worker vars from Doppler ([#242](https://github.com/solana-foundation/solana-developer-platform/pull/242)) ([0b94ef0](https://github.com/solana-foundation/solana-developer-platform/commit/0b94ef028d14c76d59301da29a4396f6ad1e1c07))

## [0.18.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.1...v0.18.2) (2026-04-29)

### Bug Fixes

* **web:** keep wallet actions button on one line ([#238](https://github.com/solana-foundation/solana-developer-platform/pull/238)) ([18c9109](https://github.com/solana-foundation/solana-developer-platform/commit/18c9109ca73fa88d3073dabd5153680825d4fd44))

## [0.18.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.18.0...v0.18.1) (2026-04-29)

### Other Changes

* Fix docs dark mode tokens ([#236](https://github.com/solana-foundation/solana-developer-platform/pull/236)) ([40d23c7](https://github.com/solana-foundation/solana-developer-platform/commit/40d23c7c23d6ecd992ac2dea7831a00484dfb584))

## [0.18.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.17.3...v0.18.0) (2026-04-29)

### Features

* add devnet faucet wallet action ([#235](https://github.com/solana-foundation/solana-developer-platform/pull/235)) ([c23f5fe](https://github.com/solana-foundation/solana-developer-platform/commit/c23f5feda038e45bc69acc7dab345db6765edbd3))

### Documentation

* fix public API readiness references ([#233](https://github.com/solana-foundation/solana-developer-platform/pull/233)) ([e5b514c](https://github.com/solana-foundation/solana-developer-platform/commit/e5b514cf11cfb3e2c6b4e81b62cb1ff177721631))

## [0.17.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.17.2...v0.17.3) (2026-04-29)

### Documentation

* align docs with SDP launch styling ([#231](https://github.com/solana-foundation/solana-developer-platform/pull/231)) ([1030b4f](https://github.com/solana-foundation/solana-developer-platform/commit/1030b4f1c883ba71c1b849a07e19d813b6da7106))

## [0.17.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.17.1...v0.17.2) (2026-04-29)

### Bug Fixes

* refresh wallet provisioning modal ([#230](https://github.com/solana-foundation/solana-developer-platform/pull/230)) ([5913aea](https://github.com/solana-foundation/solana-developer-platform/commit/5913aeaa53f8c7508dfbe5b01f1be0aa3cb069a1))

### Documentation

* add provider onboarding guidelines ([#229](https://github.com/solana-foundation/solana-developer-platform/pull/229)) ([926fe02](https://github.com/solana-foundation/solana-developer-platform/commit/926fe02e45077bcfc91274fe16cf32a4ba6aa2d2))
* remove unfinished public wording ([#225](https://github.com/solana-foundation/solana-developer-platform/pull/225)) ([c3b1ea1](https://github.com/solana-foundation/solana-developer-platform/commit/c3b1ea1d7d7ea28db1fb2b28a6d95f2a3bfadd32))
* simplify README and public OpenAPI ([#223](https://github.com/solana-foundation/solana-developer-platform/pull/223)) ([2bc0bb9](https://github.com/solana-foundation/solana-developer-platform/commit/2bc0bb95532782e0b0bbad9bba2eb7779ac3c17b))

### Maintenance

* remove stale kv service wrapper ([#226](https://github.com/solana-foundation/solana-developer-platform/pull/226)) ([8e6e0bb](https://github.com/solana-foundation/solana-developer-platform/commit/8e6e0bbbf8319c3ca8cf0d0566d9a96e3e35dd5a))
* HOO-444 make providers optional for self hosted ([#228](https://github.com/solana-foundation/solana-developer-platform/pull/228)) ([e1af00f](https://github.com/solana-foundation/solana-developer-platform/commit/e1af00f3ec01fd2244e06b238988b6acd586d213))
* HOO-424 rewrite repo docs for open source launch ([#193](https://github.com/solana-foundation/solana-developer-platform/pull/193)) ([87c452a](https://github.com/solana-foundation/solana-developer-platform/commit/87c452a91faf5a1923fefd4525f675c0d4645042))
* remove stale web infra scaffolding ([a214f62](https://github.com/solana-foundation/solana-developer-platform/commit/a214f62cd027b99254d8e7ad49e2f5234d563d41))

## [0.17.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.17.0...v0.17.1) (2026-04-21)

### Other Changes

* Align API playground status badges ([#221](https://github.com/solana-foundation/solana-developer-platform/pull/221)) ([9c35c4e](https://github.com/solana-foundation/solana-developer-platform/commit/9c35c4ed247b978bb848aa1fedc2fcf70fcff114))

## [0.17.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.6...v0.17.0) (2026-04-21)

### Features

* **deps:** upgrade Clerk to v7 ([#219](https://github.com/solana-foundation/solana-developer-platform/pull/219)) ([b8d4913](https://github.com/solana-foundation/solana-developer-platform/commit/b8d4913c9d62d2ca2a2f54f25b43b14f26732517))

### Maintenance

* **deps:** bump the actions group with 4 updates ([#198](https://github.com/solana-foundation/solana-developer-platform/pull/198)) ([d531b70](https://github.com/solana-foundation/solana-developer-platform/commit/d531b70e45f2393cc53c6a77109d96988a96212e))

### Other Changes

* Remove vulnerable Vercel Toolbar dependency ([#220](https://github.com/solana-foundation/solana-developer-platform/pull/220)) ([2604490](https://github.com/solana-foundation/solana-developer-platform/commit/26044902ee5050c4c7baee4f3f58c13ea91eacef))

## [0.16.6](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.5...v0.16.6) (2026-04-20)

### Maintenance

* **deps:** bundle toolchain updates ([#216](https://github.com/solana-foundation/solana-developer-platform/pull/216)) ([fc0a4fe](https://github.com/solana-foundation/solana-developer-platform/commit/fc0a4fe01ac12a7d16ab475c67f734aa1966cd47))
* **deps:** bundle zod openapi updates ([#214](https://github.com/solana-foundation/solana-developer-platform/pull/214)) ([71e6b29](https://github.com/solana-foundation/solana-developer-platform/commit/71e6b297e9ef95fbba8578b984e5cb4872488ac0))

## [0.16.5](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.4...v0.16.5) (2026-04-20)

### Bug Fixes

* render Wrangler config from Doppler for API deploys ([#195](https://github.com/solana-foundation/solana-developer-platform/pull/195)) ([f0859b7](https://github.com/solana-foundation/solana-developer-platform/commit/f0859b7e4212b2ec809c316925a6ee07735dad45))

### Maintenance

* **deps:** bundle docs framework updates ([18df8a7](https://github.com/solana-foundation/solana-developer-platform/commit/18df8a71fb24d485112df800a41b3abdb993ac1f))
* **deps:** bundle easy dependabot updates ([#212](https://github.com/solana-foundation/solana-developer-platform/pull/212)) ([9b708eb](https://github.com/solana-foundation/solana-developer-platform/commit/9b708eb80e4e3e680575cd60eb25f50aa8b75cd0))
* HOO-421 add initial versions ([#190](https://github.com/solana-foundation/solana-developer-platform/pull/190)) ([0351e4a](https://github.com/solana-foundation/solana-developer-platform/commit/0351e4ae41d575b33cbd3c32081370ee7b64f2e5))

### Other Changes

* Add config for dependabot and separate actions for codeql and dependency review ([#187](https://github.com/solana-foundation/solana-developer-platform/pull/187)) ([a6f29f9](https://github.com/solana-foundation/solana-developer-platform/commit/a6f29f95f99d6c9f38677b0e2591b0fd7a878ba8))

## [0.16.4](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.3...v0.16.4) (2026-04-16)

### Bug Fixes

* **web:** make api key wallet modal scroll ([#191](https://github.com/solana-foundation/solana-developer-platform/pull/191)) ([e60ff1e](https://github.com/solana-foundation/solana-developer-platform/commit/e60ff1ee85e874f90b7b84ae19a3459ca274c448))

### Maintenance

* HOO-420 Sanitize tracked credentials and infra config ([#186](https://github.com/solana-foundation/solana-developer-platform/pull/186)) ([92dde21](https://github.com/solana-foundation/solana-developer-platform/commit/92dde21ef1a0a22f75ae873710f20aef7af9ee5f))

## [0.16.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.2...v0.16.3) (2026-04-14)

### Maintenance

* Remediate high severity dependency advisories ([#174](https://github.com/solana-foundation/solana-developer-platform/pull/174)) ([d986a6b](https://github.com/solana-foundation/solana-developer-platform/commit/d986a6b5ba8fd4b76b31bffede9019e943aa75c8))

## [0.16.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.1...v0.16.2) (2026-04-13)

### Bug Fixes

* add tos notice to auth pages ([#184](https://github.com/solana-foundation/solana-developer-platform/pull/184)) ([ff7d87f](https://github.com/solana-foundation/solana-developer-platform/commit/ff7d87f3e52b9a7483c626a3bb1696266fec3491))

## [0.16.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.16.0...v0.16.1) (2026-04-13)

### Other Changes

* default new organizations to enterprise tier ([#182](https://github.com/solana-foundation/solana-developer-platform/pull/182)) ([41662a3](https://github.com/solana-foundation/solana-developer-platform/commit/41662a34a8c7d707e6d42cd37ee749b301a6b14d))

## [0.16.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.15.2...v0.16.0) (2026-04-13)

### Features

* add issuance allowlist and denylist controls ([#179](https://github.com/solana-foundation/solana-developer-platform/pull/179)) ([8a8e16b](https://github.com/solana-foundation/solana-developer-platform/commit/8a8e16b2a539b7f22cb3ac6efac29057dc5a5f4b))

### Bug Fixes

* make homepage dashboard CTA sign in ([#181](https://github.com/solana-foundation/solana-developer-platform/pull/181)) ([8b61a97](https://github.com/solana-foundation/solana-developer-platform/commit/8b61a972e06696d0a204c22b79f9309f9f38dac0))
* **sdp-web:** restore landing sign-in button ([#173](https://github.com/solana-foundation/solana-developer-platform/pull/173)) ([98f4b15](https://github.com/solana-foundation/solana-developer-platform/commit/98f4b151b8235c790f309d20a9becb20b2e76ad8))

## [0.15.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.15.1...v0.15.2) (2026-04-13)

### Bug Fixes

* support configurable issuance token setup ([#177](https://github.com/solana-foundation/solana-developer-platform/pull/177)) ([21cc4ad](https://github.com/solana-foundation/solana-developer-platform/commit/21cc4ad3371f8478385a3b1b8eb240882cacb01a))

## [0.15.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.15.0...v0.15.1) (2026-04-13)

### Bug Fixes

* remove SOL balances from payments UI (PRO-1126) ([#175](https://github.com/solana-foundation/solana-developer-platform/pull/175)) ([93db592](https://github.com/solana-foundation/solana-developer-platform/commit/93db59259b7b909bb54c2ccf3cb314853445ac39))

## [0.15.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.7...v0.15.0) (2026-04-10)

### Features

* PRO-1085 sentry user feedback ([#159](https://github.com/solana-foundation/solana-developer-platform/pull/159)) ([5a5ce55](https://github.com/solana-foundation/solana-developer-platform/commit/5a5ce55071ee2b89b0fd09d79db085affdc9bcd0))
* **api:** sync Clerk organizations from webhooks ([#167](https://github.com/solana-foundation/solana-developer-platform/pull/167)) ([3932813](https://github.com/solana-foundation/solana-developer-platform/commit/3932813c2b79b63fd8e18eda812a4060e00ef14e))

### Bug Fixes

* **sdp-web:** restore dashboard button and feedback styling ([#172](https://github.com/solana-foundation/solana-developer-platform/pull/172)) ([c3babf8](https://github.com/solana-foundation/solana-developer-platform/commit/c3babf8a18f993b45cd5e0c881e776602666e1ee))
* show wallet deposits in recent transactions ([#170](https://github.com/solana-foundation/solana-developer-platform/pull/170)) ([5e40be9](https://github.com/solana-foundation/solana-developer-platform/commit/5e40be926a7fcf9ac53aaa441236ea2bd55a84fa))
* use pointer cursor for interactive controls ([#168](https://github.com/solana-foundation/solana-developer-platform/pull/168)) ([9a885c7](https://github.com/solana-foundation/solana-developer-platform/commit/9a885c7d7c0a9829942d4403172cd41e54bb7aff))

### Refactors

* **sdp-web:** migrate to Solana design system ([44b73c1](https://github.com/solana-foundation/solana-developer-platform/commit/44b73c18520dd373de21699c5cdd9cc663503015))

### Maintenance

* split integration tests ([a95bede](https://github.com/solana-foundation/solana-developer-platform/commit/a95bede09943f712f7c2c08d173dbe2c9f96a3df))

## [0.14.7](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.6...v0.14.7) (2026-04-10)

### Bug Fixes

* restore docs proxy origin ([#164](https://github.com/solana-foundation/solana-developer-platform/pull/164)) ([8e681e5](https://github.com/solana-foundation/solana-developer-platform/commit/8e681e595b9c2e0782d9d607a9f97d1da194bb58))

## [0.14.6](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.5...v0.14.6) (2026-04-10)

### Bug Fixes

* remove auth entry feature gates ([#162](https://github.com/solana-foundation/solana-developer-platform/pull/162)) ([54ad74e](https://github.com/solana-foundation/solana-developer-platform/commit/54ad74e82e3b8f2607c1d5f9d4d05c0e9970ba3d))

## [0.14.5](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.4...v0.14.5) (2026-04-09)

### Maintenance

* prepare webhook-only onboarding deploy cleanup ([c83883d](https://github.com/solana-foundation/solana-developer-platform/commit/c83883d87c2fd20095fc33166d1216adc1ebbe9d))
* adopt Doppler as SDP's secret source of truth ([58afe80](https://github.com/solana-foundation/solana-developer-platform/commit/58afe80fc0fab683f118cf767a2d20b53456fc1e))

## [0.14.4](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.3...v0.14.4) (2026-04-03)

### Refactors

* replace vendored cdp keychain with upstream package ([#154](https://github.com/solana-foundation/solana-developer-platform/pull/154)) ([f9b035e](https://github.com/solana-foundation/solana-developer-platform/commit/f9b035e24201c7122fe74c0bdf3d51517e148e4b))

## [0.14.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.2...v0.14.3) (2026-04-03)

### Refactors

* replace vendored para keychain with upstream package ([#153](https://github.com/solana-foundation/solana-developer-platform/pull/153)) ([0b878b3](https://github.com/solana-foundation/solana-developer-platform/commit/0b878b3d3e0182d868fba4d7ca585d3f52d50e60))

## [0.14.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.1...v0.14.2) (2026-04-03)

### Bug Fixes

* remove wallet faucet action from dashboard UI ([#151](https://github.com/solana-foundation/solana-developer-platform/pull/151)) ([bbc7013](https://github.com/solana-foundation/solana-developer-platform/commit/bbc7013999eec8257f5f7e96e00ae83f93587a32))

## [0.14.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.14.0...v0.14.1) (2026-04-03)

### Maintenance

* speed up browser e2e pipeline ([#149](https://github.com/solana-foundation/solana-developer-platform/pull/149)) ([978ed3b](https://github.com/solana-foundation/solana-developer-platform/commit/978ed3be40747301a90405338894ac4f53922982))

## [0.14.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.13.1...v0.14.0) (2026-04-03)

### Features

* add individual and enterprise provider tier gating ([#147](https://github.com/solana-foundation/solana-developer-platform/pull/147)) ([0c489a0](https://github.com/solana-foundation/solana-developer-platform/commit/0c489a00d0360a8025343b27489a52a3783a81d7))

## [0.13.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.13.0...v0.13.1) (2026-04-02)

### Maintenance

* template devnet rpc provider config ([#145](https://github.com/solana-foundation/solana-developer-platform/pull/145)) ([c6c1ea1](https://github.com/solana-foundation/solana-developer-platform/commit/c6c1ea1817b4a9b6cafe7da583d2084e0373b6a3))

## [0.13.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.12.0...v0.13.0) (2026-04-02)

### Features

* cut SDP over to Postgres and stabilize hidden auth entry rollout ([#143](https://github.com/solana-foundation/solana-developer-platform/pull/143)) ([f033fec](https://github.com/solana-foundation/solana-developer-platform/commit/f033fec630425cb495cdeaf884065e1a211d0da8))

## [0.12.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.11.1...v0.12.0) (2026-04-01)

### Features

* cut sdp-api over to Hyperdrive-backed Postgres ([#141](https://github.com/solana-foundation/solana-developer-platform/pull/141)) ([d78f50b](https://github.com/solana-foundation/solana-developer-platform/commit/d78f50b12afb1ca4b3c6789e71eb4386bf5d5a1c))

## [0.11.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.11.0...v0.11.1) (2026-03-25)

### Maintenance

* **web:** add local vercel toolbar support ([#139](https://github.com/solana-foundation/solana-developer-platform/pull/139)) ([efe6dc9](https://github.com/solana-foundation/solana-developer-platform/commit/efe6dc96621257ca0072c30316fc0aa19dd05d98))

## [0.11.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.10.3...v0.11.0) (2026-03-25)

### Features

* **web:** gate clerk auth entry with vercel flags ([#138](https://github.com/solana-foundation/solana-developer-platform/pull/138)) ([01527f4](https://github.com/solana-foundation/solana-developer-platform/commit/01527f4846c742dd1ec74840b04e2ba30973ba67))

### Bug Fixes

* **payments:** remove SOL from ramp asset options ([#136](https://github.com/solana-foundation/solana-developer-platform/pull/136)) ([9d8a948](https://github.com/solana-foundation/solana-developer-platform/commit/9d8a9481118e96ba4f003e6008361e6468e6adca))

## [0.10.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.10.2...v0.10.3) (2026-03-24)

### Bug Fixes

* point docs dashboard link to the SDP root ([#134](https://github.com/solana-foundation/solana-developer-platform/pull/134)) ([7427d38](https://github.com/solana-foundation/solana-developer-platform/commit/7427d38b1d70e48f1c4501d14fcb07e4100c59e7))

## [0.10.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.10.1...v0.10.2) (2026-03-23)

### Bug Fixes

* reuse Clerk auth work and move AI docs into /docs ([#132](https://github.com/solana-foundation/solana-developer-platform/pull/132)) ([0a8d4b1](https://github.com/solana-foundation/solana-developer-platform/commit/0a8d4b17dc94dcb471dea9cb10c6377feec16ef5))

## [0.10.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.10.0...v0.10.1) (2026-03-23)

### Bug Fixes

* configure git identity before publishing release tag ([#130](https://github.com/solana-foundation/solana-developer-platform/pull/130)) ([732b398](https://github.com/solana-foundation/solana-developer-platform/commit/732b39896ab0b1a5fd3a7c69bfb043754e2e33de))

## [0.10.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.9.0...v0.10.0) (2026-03-23)

### Features

* refresh landing hero copy ([#124](https://github.com/solana-foundation/solana-developer-platform/pull/124)) ([0527fa9](https://github.com/solana-foundation/solana-developer-platform/commit/0527fa98f3ac2f544a886e16d4b2c9057ee2544c))

### Bug Fixes

* preserve package formatting in release flow ([#129](https://github.com/solana-foundation/solana-developer-platform/pull/129)) ([efb8c8f](https://github.com/solana-foundation/solana-developer-platform/commit/efb8c8f75b3be6c2cea43f808148f5de47cffee0))
* handle non-captured git calls in release flow ([#127](https://github.com/solana-foundation/solana-developer-platform/pull/127)) ([7756c3a](https://github.com/solana-foundation/solana-developer-platform/commit/7756c3ac1d77c7a99ae5594e1db6f5c767ea3132))
* quote release workflow conditions ([#126](https://github.com/solana-foundation/solana-developer-platform/pull/126)) ([8762727](https://github.com/solana-foundation/solana-developer-platform/commit/8762727c8bb5aa36475e07ced53db25714119e2b))
* docs postman collection links ([#123](https://github.com/solana-foundation/solana-developer-platform/pull/123)) ([34805cc](https://github.com/solana-foundation/solana-developer-platform/commit/34805ccc8709c2a99ac2b4208a736c1b040cb283))

## [0.9.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.8.0...v0.9.0) (2026-03-23)


### Features

* add persisted dashboard cache layer ([#121](https://github.com/solana-foundation/solana-developer-platform/issues/121)) ([9c68328](https://github.com/solana-foundation/solana-developer-platform/commit/9c683282b84c5121d44be4c54a7edc8f9c436aba))

## [0.8.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.7.0...v0.8.0) (2026-03-23)


### Features

* simplify waitlist gate on landing page ([#119](https://github.com/solana-foundation/solana-developer-platform/issues/119)) ([5c5b9df](https://github.com/solana-foundation/solana-developer-platform/commit/5c5b9df3e9e62a054215c87dbda525c7b83beda3))

## [0.7.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.6.1...v0.7.0) (2026-03-23)


### Features

* add waitlist CTA to gated auth landing ([#117](https://github.com/solana-foundation/solana-developer-platform/issues/117)) ([78e0a3f](https://github.com/solana-foundation/solana-developer-platform/commit/78e0a3fc7a0413eb5fc8cd699e4304813935ced9))

## [0.6.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.6.0...v0.6.1) (2026-03-23)


### Bug Fixes

* gate production auth entry points ([#115](https://github.com/solana-foundation/solana-developer-platform/issues/115)) ([9473cb1](https://github.com/solana-foundation/solana-developer-platform/commit/9473cb134f7bbe441b5428fd134f33503bd899c0))

## [0.6.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.5.3...v0.6.0) (2026-03-22)


### Features

* **custody:** streamline Fireblocks platform flow ([#112](https://github.com/solana-foundation/solana-developer-platform/issues/112)) ([60ae76f](https://github.com/solana-foundation/solana-developer-platform/commit/60ae76f266802ac3d37ef838cc462848649de1d0))
* **docs:** add generated public Postman collection ([#111](https://github.com/solana-foundation/solana-developer-platform/issues/111)) ([7724d68](https://github.com/solana-foundation/solana-developer-platform/commit/7724d68c30e03f9b98192650b85ab09655004fa9))
* **observability:** add page and request timing traces ([#109](https://github.com/solana-foundation/solana-developer-platform/issues/109)) ([1f4d26d](https://github.com/solana-foundation/solana-developer-platform/commit/1f4d26d79e36c9691c989125e28a85c0307ac2f7))
* **payments:** improve dashboard balances and responsiveness ([#106](https://github.com/solana-foundation/solana-developer-platform/issues/106)) ([585af77](https://github.com/solana-foundation/solana-developer-platform/commit/585af775f5ff5e90e000ccb613e41a28acf9203b))
* **payments:** move send and receive into full-page flows ([#105](https://github.com/solana-foundation/solana-developer-platform/issues/105)) ([dd24953](https://github.com/solana-foundation/solana-developer-platform/commit/dd2495397cf2d737c38ea8e97ee3a050fe876a45))
* refine dashboard permissions, issuance UX, and wallet activity ([#113](https://github.com/solana-foundation/solana-developer-platform/issues/113)) ([a67019e](https://github.com/solana-foundation/solana-developer-platform/commit/a67019ec4d31c62d3e8423497f5b36a25d10e638))


### Bug Fixes

* **api:** prevent dev RPC config drift ([#101](https://github.com/solana-foundation/solana-developer-platform/issues/101)) ([f43ed93](https://github.com/solana-foundation/solana-developer-platform/commit/f43ed931dea99cd4531f1e1a9a76842d51dc23b8))
* **web:** improve token status and api key actions ([#104](https://github.com/solana-foundation/solana-developer-platform/issues/104)) ([d435cf4](https://github.com/solana-foundation/solana-developer-platform/commit/d435cf484c234837377ab93f5600905b9af47a03))


### Performance Improvements

* **dashboard:** defer heavy wallet and activity loads ([#110](https://github.com/solana-foundation/solana-developer-platform/issues/110)) ([87605b8](https://github.com/solana-foundation/solana-developer-platform/commit/87605b810aa6dc4d7a0905c5cd0d4cc51039a218))

## [0.5.3](https://github.com/solana-foundation/solana-developer-platform/compare/v0.5.2...v0.5.3) (2026-03-17)


### Bug Fixes

* **custody:** improve wallet and token management flows ([#96](https://github.com/solana-foundation/solana-developer-platform/issues/96)) ([66e2f8f](https://github.com/solana-foundation/solana-developer-platform/commit/66e2f8f7c1409c7bd46a748fe224d0c85c75acdf))

## [0.5.2](https://github.com/solana-foundation/solana-developer-platform/compare/v0.5.1...v0.5.2) (2026-03-14)


### Bug Fixes

* **wallets:** remove provider card descriptions ([#94](https://github.com/solana-foundation/solana-developer-platform/issues/94)) ([594e00e](https://github.com/solana-foundation/solana-developer-platform/commit/594e00e96573150beb32e635eb86b842e3236a9f))

## [0.5.1](https://github.com/solana-foundation/solana-developer-platform/compare/v0.5.0...v0.5.1) (2026-03-13)


### Bug Fixes

* **web:** route home wallet CTA to wallets ([#92](https://github.com/solana-foundation/solana-developer-platform/issues/92)) ([5e461d9](https://github.com/solana-foundation/solana-developer-platform/commit/5e461d980357bfa6ebb5268e5822be2808f4b100))

## [0.5.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.4.0...v0.5.0) (2026-03-13)


### Features

* **docs:** add ai discovery resources ([#85](https://github.com/solana-foundation/solana-developer-platform/issues/85)) ([b57bcf8](https://github.com/solana-foundation/solana-developer-platform/commit/b57bcf803662890e4c1b16b53957ecf55fc91f2f))
* **wallets:** redesign setup and management flows ([#89](https://github.com/solana-foundation/solana-developer-platform/issues/89)) ([2e0a309](https://github.com/solana-foundation/solana-developer-platform/commit/2e0a309d08a8b25141ec4f5619f8e6953b4cbf2f))


### Bug Fixes

* tolerate wallet balance RPC failures ([#91](https://github.com/solana-foundation/solana-developer-platform/issues/91)) ([6db468c](https://github.com/solana-foundation/solana-developer-platform/commit/6db468ceba7b76dcdcd7f077b8a0dcc294c47880))


### Performance Improvements

* improve dashboard load performance ([#90](https://github.com/solana-foundation/solana-developer-platform/issues/90)) ([33035a7](https://github.com/solana-foundation/solana-developer-platform/commit/33035a7243b0c9fb1e309afcc4f75ce8a81b3b1c))

## [0.4.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.3.0...v0.4.0) (2026-03-12)


### Features

* **api:** unify wallet-scoped authorization ([#81](https://github.com/solana-foundation/solana-developer-platform/issues/81)) ([63caac2](https://github.com/solana-foundation/solana-developer-platform/commit/63caac2313f4ec41f5efd7ee709846217d5b46d9))
* **dashboard:** redesign home summary ([#80](https://github.com/solana-foundation/solana-developer-platform/issues/80)) ([2d2533e](https://github.com/solana-foundation/solana-developer-platform/commit/2d2533e970cf834a693c3bfed78d2789cfde1e82))
* **docs:** add postman api key suite ([#82](https://github.com/solana-foundation/solana-developer-platform/issues/82)) ([eb3cebc](https://github.com/solana-foundation/solana-developer-platform/commit/eb3cebcdc297b55004f30b48452d0e74dcd7d6db))
* **issuance:** redesign token management workflow ([#84](https://github.com/solana-foundation/solana-developer-platform/issues/84)) ([3973bb8](https://github.com/solana-foundation/solana-developer-platform/commit/3973bb8a8df22924e5ae3911338a46a70ee54f02))
* **payments:** overhaul payments overview and ramp demos ([#78](https://github.com/solana-foundation/solana-developer-platform/issues/78)) ([c12efeb](https://github.com/solana-foundation/solana-developer-platform/commit/c12efeb9a2d7e7d70c04ef214e231c883b6404be))

## [0.3.0](https://github.com/solana-foundation/solana-developer-platform/compare/v0.2.0...v0.3.0) (2026-03-06)


### Features

* add custody config endpoints and storage ([2ef7571](https://github.com/solana-foundation/solana-developer-platform/commit/2ef75717bf3808cc5d8a49caf8747cba10b455f1))
* add historial transfers ([26785a5](https://github.com/solana-foundation/solana-developer-platform/commit/26785a558d11bafd47e79f0bfb03ea89838d9327))
* add Mosaic service helpers ([e7ad10a](https://github.com/solana-foundation/solana-developer-platform/commit/e7ad10ae9cc7b624f2aa9d52a4a0e9d739c60cb7))
* add org-level rpc provider settings and relay coverage ([dded1f5](https://github.com/solana-foundation/solana-developer-platform/commit/dded1f518479473a9206b09adeab601c0344feb9))
* align token templates with Mosaic ([1b0833b](https://github.com/solana-foundation/solana-developer-platform/commit/1b0833b79b5692600f93e910b5152006e752ea9f))
* **api:** add /webhooks/clerk/link-orgs alias ([#11](https://github.com/solana-foundation/solana-developer-platform/issues/11)) ([d81f256](https://github.com/solana-foundation/solana-developer-platform/commit/d81f25672c05207eed722f3259b276c68c0ac5b4))
* **api:** add BVNK ramps provider + hawk auth support ([#61](https://github.com/solana-foundation/solana-developer-platform/issues/61)) ([23216ec](https://github.com/solana-foundation/solana-developer-platform/commit/23216ec00764d432c526e4cc8eaa91e60380c7f8))
* **api:** add custody switch and default wallet endpoints ([04d0799](https://github.com/solana-foundation/solana-developer-platform/commit/04d079978cf395593331099023dd9303da14fbde))
* **api:** add privy signer support ([c723267](https://github.com/solana-foundation/solana-developer-platform/commit/c7232674082a47d3222d32268737494f71eb169a))
* **api:** add privy signing provider ([8d5b3f3](https://github.com/solana-foundation/solana-developer-platform/commit/8d5b3f395b934972a8b3f3fb1de56739d2142c5f))
* **api:** add project-aware RPC relay round-robin ([3c1ef36](https://github.com/solana-foundation/solana-developer-platform/commit/3c1ef368d5f37a5e609bcaf78157514e1144fcf4))
* **api:** add rpc relay round-robin with project provider preferences ([de9dbe9](https://github.com/solana-foundation/solana-developer-platform/commit/de9dbe99d4a07bbc7934730ccc416334a9331f77))
* **api:** draft payments openapi schema ([#8](https://github.com/solana-foundation/solana-developer-platform/issues/8)) ([eedf9d7](https://github.com/solana-foundation/solana-developer-platform/commit/eedf9d7ff3051eb24f182bfe7bb7143eb7ae0a4f))
* **api:** implement payments part 1 transfer endpoints and custody-aligned wallet controls ([1daf62f](https://github.com/solana-foundation/solana-developer-platform/commit/1daf62fbf98b6eb9fab7d69fd11e65e7ceca0496))
* **api:** privy reseller custody + api key wallet binding ([db8a8e3](https://github.com/solana-foundation/solana-developer-platform/commit/db8a8e3df70b79bc5c8eff449a0b04350fec8462))
* **api:** privy reseller custody + api-key scoped signing ([77e656c](https://github.com/solana-foundation/solana-developer-platform/commit/77e656c4f0724ac6edfa2819cdbc902bc9abeb29))
* **api:** provision custody on org create ([0fb58d3](https://github.com/solana-foundation/solana-developer-platform/commit/0fb58d313a6a2645b8456de0c675328cff6cae40))
* **api:** ship high-priority issuance and org hardening ([14a31fa](https://github.com/solana-foundation/solana-developer-platform/commit/14a31fa174d757e29b68c213f262ca801648ba2b))
* **api:** use api-key scoped signer for issuance ([da602fb](https://github.com/solana-foundation/solana-developer-platform/commit/da602fb4605b24cabd2bda5b782d5ffe53237248))
* **api:** wire coinbase CDP runtime signer via keychain adapter ([8812f3b](https://github.com/solana-foundation/solana-developer-platform/commit/8812f3be7a6b8d5651f508f095fa37293668da1d))
* **auth:** Clerk allowlist + org invites ([#10](https://github.com/solana-foundation/solana-developer-platform/issues/10)) ([5ad48b5](https://github.com/solana-foundation/solana-developer-platform/commit/5ad48b5c5ffeabe36e779ded388582b344811e35))
* **cdp:** add coinbase CDP custody provisioning integration ([135248d](https://github.com/solana-foundation/solana-developer-platform/commit/135248d098a64d4dfb0f39c5912bef25bad6c664))
* **cdp:** enable coinbase runtime signer and wallet check flow ([0d0969f](https://github.com/solana-foundation/solana-developer-platform/commit/0d0969fd7dc5ba83daf69d5d8e77ec570fbfdf21))
* **ci:** automate tagged production releases ([#73](https://github.com/solana-foundation/solana-developer-platform/issues/73)) ([91fcc24](https://github.com/solana-foundation/solana-developer-platform/commit/91fcc243c9f4bd260affc947ece954ed3a99e570))
* **compliance:** Compliance risk scores ([#58](https://github.com/solana-foundation/solana-developer-platform/issues/58)) ([89ccfaa](https://github.com/solana-foundation/solana-developer-platform/commit/89ccfaa9f788dcba0c273f1c5a94625b0ba94f5b))
* **custody:** add Para provider parity via internal keychain module ([#42](https://github.com/solana-foundation/solana-developer-platform/issues/42)) ([926ee1d](https://github.com/solana-foundation/solana-developer-platform/commit/926ee1d193f027e8b8a25972cc01a13323e0ef56))
* **custody:** add Turnkey provider and provider-switch wallet reuse UX ([#41](https://github.com/solana-foundation/solana-developer-platform/issues/41)) ([1c95362](https://github.com/solana-foundation/solana-developer-platform/commit/1c9536223edee06dbfa77d3bef0512e29cdc5ce1))
* **custody:** align fireblocks setup and switch provider flows ([dc627da](https://github.com/solana-foundation/solana-developer-platform/commit/dc627da0126b60d641e74f790fceb89d97024f67))
* **custody:** align Fireblocks setup and switch provider flows ([948fed6](https://github.com/solana-foundation/solana-developer-platform/commit/948fed68ff2ae81cecf23417cf1be497be2aeeb0))
* **custody:** support multi-provider signer and provider lifecycle wallets ([#62](https://github.com/solana-foundation/solana-developer-platform/issues/62)) ([851782f](https://github.com/solana-foundation/solana-developer-platform/commit/851782f67c85c76593ad9068abf6a85bba137e84))
* **custody:** web UI for provider + wallet management ([5537ce1](https://github.com/solana-foundation/solana-developer-platform/commit/5537ce1b71a1b311bb0fac3a30f90a3ca78e3dfd))
* docs ([#59](https://github.com/solana-foundation/solana-developer-platform/issues/59)) ([815491c](https://github.com/solana-foundation/solana-developer-platform/commit/815491c5e8ca3e6028c9d77bd229daa98bca6f7d))
* guide onboarding when issuance API key is invalid ([718793d](https://github.com/solana-foundation/solana-developer-platform/commit/718793dd4cfa0611b38381793316dddd9f4a99c4))
* implement RPC proxy path and QuickNode provider support ([3cecec8](https://github.com/solana-foundation/solana-developer-platform/commit/3cecec89e8fa6edac17171ac5bd7bdf8f18fa7f3))
* **issuance:** add reusable endpoint playground cards ([f8e7ad8](https://github.com/solana-foundation/solana-developer-platform/commit/f8e7ad8dc100a9808d40ba21f767bbc1508f9254))
* **issuance:** make playground endpoints collapsible ([0c6cb1a](https://github.com/solana-foundation/solana-developer-platform/commit/0c6cb1acc022f15e8f9ecf728a24b9e161616eb4))
* **keychain:** add coinbase cdp signer and auth helpers ([626e170](https://github.com/solana-foundation/solana-developer-platform/commit/626e170d3ae6a9d9de76ebabc6bec1639bdc1263))
* **keychain:** add coinbase cdp signer and auth helpers ([5409af5](https://github.com/solana-foundation/solana-developer-platform/commit/5409af59ed6d1d0ab306a797f7c90b69376d6ba3))
* **keychain:** add internal coinbase cdp signer package scaffold (temporary, upstream-targeted) ([ba0d2f7](https://github.com/solana-foundation/solana-developer-platform/commit/ba0d2f7f8ffbe37b19e88af8256aab11e5fadb54))
* move emails to React templates ([411e2fd](https://github.com/solana-foundation/solana-developer-platform/commit/411e2fd50823fa6f5c554c7f985d1a3f21393f32))
* overhaul dashboard workflows and clerk auth support ([be2529b](https://github.com/solana-foundation/solana-developer-platform/commit/be2529b3da526c65846f73dc83cc44ebae58e295))
* **payments:** integrate Lightspark Grid ramps ([#55](https://github.com/solana-foundation/solana-developer-platform/issues/55)) ([aa67b4d](https://github.com/solana-foundation/solana-developer-platform/commit/aa67b4dbb0c09c873cedabcf72d9bec7e0f7d187))
* **payments:** remove ramp quotes and add MoonPay execute flows ([de2f340](https://github.com/solana-foundation/solana-developer-platform/commit/de2f34020e2cfaf8fa7182f74331df6ea8377e19))
* **payments:** remove ramp quotes and add MoonPay executes ([7eba69d](https://github.com/solana-foundation/solana-developer-platform/commit/7eba69d77b6d18ea4a8385828d11eea5eb6ce104))
* **payments:** wire dashboard payments UI and allow Clerk JWT auth ([#57](https://github.com/solana-foundation/solana-developer-platform/issues/57)) ([d617b36](https://github.com/solana-foundation/solana-developer-platform/commit/d617b365ab2a45593a3ec4ad54e26e1f64c08814))
* **playground:** attach selected api key secret for real execution ([a379b10](https://github.com/solana-foundation/solana-developer-platform/commit/a379b108e049a6abfd6b49e737c14ea79dc3cd8a))
* scaffold issuance dashboard phase one ([78defbb](https://github.com/solana-foundation/solana-developer-platform/commit/78defbbeb5e2c6024b7eaef881a0192e08b4d5fe))
* **sdp-web:** refactor create token modal flow (PRO-868) ([ed4d501](https://github.com/solana-foundation/solana-developer-platform/commit/ed4d501bef8dd441cc7770c01041078315ccc707))
* switch signing adapters to solana keychain ([0bae05d](https://github.com/solana-foundation/solana-developer-platform/commit/0bae05ddce083a9d0893a1db22050f1e0684b8fa))
* **web:** add custody setup and provider switch pages ([2170086](https://github.com/solana-foundation/solana-developer-platform/commit/21700861d4fa0c4689a5273bc904f0b10fe70a48))


### Bug Fixes

* add issuance transaction history and idempotency parity ([d160379](https://github.com/solana-foundation/solana-developer-platform/commit/d160379ce293a65a0fd1defe351ce0e0b3f44d44))
* address custody review regressions ([4098761](https://github.com/solana-foundation/solana-developer-platform/commit/40987612b4c33f79a53f6dad3f0db19734cf3faa))
* **api:** close custody/openapi merge blockers ([8f87e2e](https://github.com/solana-foundation/solana-developer-platform/commit/8f87e2ef91959b5769797b77b193b910c8eefebe))
* **api:** handle Coinbase account already_exists and scope account names ([#40](https://github.com/solana-foundation/solana-developer-platform/issues/40)) ([f684970](https://github.com/solana-foundation/solana-developer-platform/commit/f684970e99bd65ad5401ab8ea5580829f8e6f22e))
* **api:** honor project rpc settings in relay target resolution ([d6dc869](https://github.com/solana-foundation/solana-developer-platform/commit/d6dc869964307e3d77136bf078fba1cc8dbb7af3))
* **api:** use org-aware rpc target for wallet signer check ([#39](https://github.com/solana-foundation/solana-developer-platform/issues/39)) ([bf8c330](https://github.com/solana-foundation/solana-developer-platform/commit/bf8c330226e42f83cf9fe833358468c35748a440))
* **auth:** stabilize Clerk token usage in issuance page ([bd3cd09](https://github.com/solana-foundation/solana-developer-platform/commit/bd3cd09dacd56e0c5a4b50aa99c478d4079557e0))
* **ci:** align release tags with production deploys ([#75](https://github.com/solana-foundation/solana-developer-platform/issues/75)) ([d80c444](https://github.com/solana-foundation/solana-developer-platform/commit/d80c4446b05a6a109daa6ae63106b0f093c6ef39))
* **ci:** build keychain-coinbase before integration tests ([7a255a7](https://github.com/solana-foundation/solana-developer-platform/commit/7a255a77c8c7269057e7aff419967d197280942f))
* **ci:** emit keychain-coinbase build artifacts and normalize formatting ([521ab4a](https://github.com/solana-foundation/solana-developer-platform/commit/521ab4a0684bce9c14e46e98d2b3cbfc38fab6e6))
* **ci:** gate mosaic fee sponsorship on explicit kora env ([2673240](https://github.com/solana-foundation/solana-developer-platform/commit/26732400b30d93190ce86c6c465f7762a8fe0720))
* **ci:** resolve lint and transaction binding regressions ([7dbb653](https://github.com/solana-foundation/solana-developer-platform/commit/7dbb6537e91a19933cceedce2df3efdca3cfe79b))
* **custody:** require fireblocks credentials in setup flow ([d074476](https://github.com/solana-foundation/solana-developer-platform/commit/d074476590641d9a3cc23eba8f62e7c1d68c91f3))
* **custody:** support Clerk auth and onboarding gating ([e70dc01](https://github.com/solana-foundation/solana-developer-platform/commit/e70dc01a97deb450fb016cc0ad73b328d7202faf))
* export new issuance OpenAPI schema symbols ([7f124ef](https://github.com/solana-foundation/solana-developer-platform/commit/7f124ef61071b1180f7342e1425793f11cdfea2f))
* harden signing and Mosaic mint/freeze ([aca581c](https://github.com/solana-foundation/solana-developer-platform/commit/aca581cf4ca75b26df66665e54ea201c1700839a))
* high-priority API reliability fixes ([bc2b538](https://github.com/solana-foundation/solana-developer-platform/commit/bc2b538b96a9f6a7c253be2b0f74b59ea5b9a5bd))
* **issuance:** correct prepare transaction persistence ([4151c79](https://github.com/solana-foundation/solana-developer-platform/commit/4151c79d106def69ae25fa246851f1cb878e33ab))
* **issuance:** resolve malformed function declarations ([bdeb294](https://github.com/solana-foundation/solana-developer-platform/commit/bdeb294d47b48235f171b62d34d8c32caa19093f))
* **kora:** retry signAndSend on blockhash not found ([dced38e](https://github.com/solana-foundation/solana-developer-platform/commit/dced38ef301c50a5650e35a87adb46a4b4c52047))
* **kora:** stabilize devnet integration blockhash flake ([06fffd9](https://github.com/solana-foundation/solana-developer-platform/commit/06fffd94983c160dfee5281df156cb657c885752))
* **lint:** sort wallets custody imports ([d5420d2](https://github.com/solana-foundation/solana-developer-platform/commit/d5420d258e883ca7e571131a35af8bd19bd14803))
* normalize custody wallet creation errors ([a0c4840](https://github.com/solana-foundation/solana-developer-platform/commit/a0c48406b38f26ba18084afce61b222bdb95bedf))
* normalize custody wallet creation errors ([5b6c846](https://github.com/solana-foundation/solana-developer-platform/commit/5b6c8465d7127e6aaa71cad3a39a90a118ca5d53))
* **payments:** enforce wallet policies on transfers ([749f875](https://github.com/solana-foundation/solana-developer-platform/commit/749f875c03f530d70cd3f10523849154dcd81b71))
* **payments:** route SOL transfer signing through Kora when configured ([0199866](https://github.com/solana-foundation/solana-developer-platform/commit/01998660563643344413e2b89e51ad9bb3c40961))
* **playground:** auto-execute with selected key or session fallback ([72a76c8](https://github.com/solana-foundation/solana-developer-platform/commit/72a76c8c9cd49f6794ebea5fb723166f20da3b8b))
* **playground:** clarify missing secret vs missing key selection ([351b898](https://github.com/solana-foundation/solana-developer-platform/commit/351b8984d28f612c5b662ffc58a9b835128c355b))
* **playground:** fallback to browser origin when api base env is unset ([b45a75b](https://github.com/solana-foundation/solana-developer-platform/commit/b45a75b2791f97b524d39d4c82c2e81fa81f2912))
* **playground:** normalize pasted bearer token and validate api key format ([572ebb6](https://github.com/solana-foundation/solana-developer-platform/commit/572ebb6a6c6086763f5c66ba00d9a9a5e9a5fcd5))
* **playground:** use server api base url for endpoint execution ([473f041](https://github.com/solana-foundation/solana-developer-platform/commit/473f0414c8b31b59d97970297601ed7c8da9848a))
* remove duplicate token transaction response import ([b13bd86](https://github.com/solana-foundation/solana-developer-platform/commit/b13bd86f3cf76fac439ec54898353c06db7654b1))
* resolve biome lint issues ([d546dba](https://github.com/solana-foundation/solana-developer-platform/commit/d546dba0a898fa246e932908f37f5d3a9d7ededf))
* **rpc:** unblock settings test and set triton endpoint ([c986ceb](https://github.com/solana-foundation/solana-developer-platform/commit/c986ceb2643267476848f6f684bba5e4a09e00fa))
* satisfy biome formatter for revokeApiKey signature ([ed0af2c](https://github.com/solana-foundation/solana-developer-platform/commit/ed0af2cda8f8628e1c4eaa027d27acdd09612935))
* **web:** move api key focus handler to client component ([dd81d16](https://github.com/solana-foundation/solana-developer-platform/commit/dd81d162293b8f5af1f72549de7510dce4d94fbc))
* **web:** route RPC settings test through playground proxy ([7d8f7ec](https://github.com/solana-foundation/solana-developer-platform/commit/7d8f7ec9319dda4e8efaae3d77c5d0286ef3477f))


### Performance Improvements

* **wallets:** stream sections with local skeletons and faster entry ([6f4301b](https://github.com/solana-foundation/solana-developer-platform/commit/6f4301b984e79722a15e97547d7e04e8c9ada406))

## [0.2.0](https://github.com/solana-foundation/solana-developer-platform/compare/solana-developer-platform-v0.1.0...solana-developer-platform-v0.2.0) (2026-03-06)


### Features

* add custody config endpoints and storage ([2ef7571](https://github.com/solana-foundation/solana-developer-platform/commit/2ef75717bf3808cc5d8a49caf8747cba10b455f1))
* add historial transfers ([26785a5](https://github.com/solana-foundation/solana-developer-platform/commit/26785a558d11bafd47e79f0bfb03ea89838d9327))
* add Mosaic service helpers ([e7ad10a](https://github.com/solana-foundation/solana-developer-platform/commit/e7ad10ae9cc7b624f2aa9d52a4a0e9d739c60cb7))
* add org-level rpc provider settings and relay coverage ([dded1f5](https://github.com/solana-foundation/solana-developer-platform/commit/dded1f518479473a9206b09adeab601c0344feb9))
* align token templates with Mosaic ([1b0833b](https://github.com/solana-foundation/solana-developer-platform/commit/1b0833b79b5692600f93e910b5152006e752ea9f))
* **api:** add /webhooks/clerk/link-orgs alias ([#11](https://github.com/solana-foundation/solana-developer-platform/issues/11)) ([d81f256](https://github.com/solana-foundation/solana-developer-platform/commit/d81f25672c05207eed722f3259b276c68c0ac5b4))
* **api:** add BVNK ramps provider + hawk auth support ([#61](https://github.com/solana-foundation/solana-developer-platform/issues/61)) ([23216ec](https://github.com/solana-foundation/solana-developer-platform/commit/23216ec00764d432c526e4cc8eaa91e60380c7f8))
* **api:** add custody switch and default wallet endpoints ([04d0799](https://github.com/solana-foundation/solana-developer-platform/commit/04d079978cf395593331099023dd9303da14fbde))
* **api:** add privy signer support ([c723267](https://github.com/solana-foundation/solana-developer-platform/commit/c7232674082a47d3222d32268737494f71eb169a))
* **api:** add privy signing provider ([8d5b3f3](https://github.com/solana-foundation/solana-developer-platform/commit/8d5b3f395b934972a8b3f3fb1de56739d2142c5f))
* **api:** add project-aware RPC relay round-robin ([3c1ef36](https://github.com/solana-foundation/solana-developer-platform/commit/3c1ef368d5f37a5e609bcaf78157514e1144fcf4))
* **api:** add rpc relay round-robin with project provider preferences ([de9dbe9](https://github.com/solana-foundation/solana-developer-platform/commit/de9dbe99d4a07bbc7934730ccc416334a9331f77))
* **api:** draft payments openapi schema ([#8](https://github.com/solana-foundation/solana-developer-platform/issues/8)) ([eedf9d7](https://github.com/solana-foundation/solana-developer-platform/commit/eedf9d7ff3051eb24f182bfe7bb7143eb7ae0a4f))
* **api:** implement payments part 1 transfer endpoints and custody-aligned wallet controls ([1daf62f](https://github.com/solana-foundation/solana-developer-platform/commit/1daf62fbf98b6eb9fab7d69fd11e65e7ceca0496))
* **api:** privy reseller custody + api key wallet binding ([db8a8e3](https://github.com/solana-foundation/solana-developer-platform/commit/db8a8e3df70b79bc5c8eff449a0b04350fec8462))
* **api:** privy reseller custody + api-key scoped signing ([77e656c](https://github.com/solana-foundation/solana-developer-platform/commit/77e656c4f0724ac6edfa2819cdbc902bc9abeb29))
* **api:** provision custody on org create ([0fb58d3](https://github.com/solana-foundation/solana-developer-platform/commit/0fb58d313a6a2645b8456de0c675328cff6cae40))
* **api:** ship high-priority issuance and org hardening ([14a31fa](https://github.com/solana-foundation/solana-developer-platform/commit/14a31fa174d757e29b68c213f262ca801648ba2b))
* **api:** use api-key scoped signer for issuance ([da602fb](https://github.com/solana-foundation/solana-developer-platform/commit/da602fb4605b24cabd2bda5b782d5ffe53237248))
* **api:** wire coinbase CDP runtime signer via keychain adapter ([8812f3b](https://github.com/solana-foundation/solana-developer-platform/commit/8812f3be7a6b8d5651f508f095fa37293668da1d))
* **auth:** Clerk allowlist + org invites ([#10](https://github.com/solana-foundation/solana-developer-platform/issues/10)) ([5ad48b5](https://github.com/solana-foundation/solana-developer-platform/commit/5ad48b5c5ffeabe36e779ded388582b344811e35))
* **cdp:** add coinbase CDP custody provisioning integration ([135248d](https://github.com/solana-foundation/solana-developer-platform/commit/135248d098a64d4dfb0f39c5912bef25bad6c664))
* **cdp:** enable coinbase runtime signer and wallet check flow ([0d0969f](https://github.com/solana-foundation/solana-developer-platform/commit/0d0969fd7dc5ba83daf69d5d8e77ec570fbfdf21))
* **ci:** automate tagged production releases ([#73](https://github.com/solana-foundation/solana-developer-platform/issues/73)) ([91fcc24](https://github.com/solana-foundation/solana-developer-platform/commit/91fcc243c9f4bd260affc947ece954ed3a99e570))
* **compliance:** Compliance risk scores ([#58](https://github.com/solana-foundation/solana-developer-platform/issues/58)) ([89ccfaa](https://github.com/solana-foundation/solana-developer-platform/commit/89ccfaa9f788dcba0c273f1c5a94625b0ba94f5b))
* **custody:** add Para provider parity via internal keychain module ([#42](https://github.com/solana-foundation/solana-developer-platform/issues/42)) ([926ee1d](https://github.com/solana-foundation/solana-developer-platform/commit/926ee1d193f027e8b8a25972cc01a13323e0ef56))
* **custody:** add Turnkey provider and provider-switch wallet reuse UX ([#41](https://github.com/solana-foundation/solana-developer-platform/issues/41)) ([1c95362](https://github.com/solana-foundation/solana-developer-platform/commit/1c9536223edee06dbfa77d3bef0512e29cdc5ce1))
* **custody:** align fireblocks setup and switch provider flows ([dc627da](https://github.com/solana-foundation/solana-developer-platform/commit/dc627da0126b60d641e74f790fceb89d97024f67))
* **custody:** align Fireblocks setup and switch provider flows ([948fed6](https://github.com/solana-foundation/solana-developer-platform/commit/948fed68ff2ae81cecf23417cf1be497be2aeeb0))
* **custody:** support multi-provider signer and provider lifecycle wallets ([#62](https://github.com/solana-foundation/solana-developer-platform/issues/62)) ([851782f](https://github.com/solana-foundation/solana-developer-platform/commit/851782f67c85c76593ad9068abf6a85bba137e84))
* **custody:** web UI for provider + wallet management ([5537ce1](https://github.com/solana-foundation/solana-developer-platform/commit/5537ce1b71a1b311bb0fac3a30f90a3ca78e3dfd))
* docs ([#59](https://github.com/solana-foundation/solana-developer-platform/issues/59)) ([815491c](https://github.com/solana-foundation/solana-developer-platform/commit/815491c5e8ca3e6028c9d77bd229daa98bca6f7d))
* guide onboarding when issuance API key is invalid ([718793d](https://github.com/solana-foundation/solana-developer-platform/commit/718793dd4cfa0611b38381793316dddd9f4a99c4))
* implement RPC proxy path and QuickNode provider support ([3cecec8](https://github.com/solana-foundation/solana-developer-platform/commit/3cecec89e8fa6edac17171ac5bd7bdf8f18fa7f3))
* **issuance:** add reusable endpoint playground cards ([f8e7ad8](https://github.com/solana-foundation/solana-developer-platform/commit/f8e7ad8dc100a9808d40ba21f767bbc1508f9254))
* **issuance:** make playground endpoints collapsible ([0c6cb1a](https://github.com/solana-foundation/solana-developer-platform/commit/0c6cb1acc022f15e8f9ecf728a24b9e161616eb4))
* **keychain:** add coinbase cdp signer and auth helpers ([626e170](https://github.com/solana-foundation/solana-developer-platform/commit/626e170d3ae6a9d9de76ebabc6bec1639bdc1263))
* **keychain:** add coinbase cdp signer and auth helpers ([5409af5](https://github.com/solana-foundation/solana-developer-platform/commit/5409af59ed6d1d0ab306a797f7c90b69376d6ba3))
* **keychain:** add internal coinbase cdp signer package scaffold (temporary, upstream-targeted) ([ba0d2f7](https://github.com/solana-foundation/solana-developer-platform/commit/ba0d2f7f8ffbe37b19e88af8256aab11e5fadb54))
* move emails to React templates ([411e2fd](https://github.com/solana-foundation/solana-developer-platform/commit/411e2fd50823fa6f5c554c7f985d1a3f21393f32))
* overhaul dashboard workflows and clerk auth support ([be2529b](https://github.com/solana-foundation/solana-developer-platform/commit/be2529b3da526c65846f73dc83cc44ebae58e295))
* **payments:** integrate Lightspark Grid ramps ([#55](https://github.com/solana-foundation/solana-developer-platform/issues/55)) ([aa67b4d](https://github.com/solana-foundation/solana-developer-platform/commit/aa67b4dbb0c09c873cedabcf72d9bec7e0f7d187))
* **payments:** remove ramp quotes and add MoonPay execute flows ([de2f340](https://github.com/solana-foundation/solana-developer-platform/commit/de2f34020e2cfaf8fa7182f74331df6ea8377e19))
* **payments:** remove ramp quotes and add MoonPay executes ([7eba69d](https://github.com/solana-foundation/solana-developer-platform/commit/7eba69d77b6d18ea4a8385828d11eea5eb6ce104))
* **payments:** wire dashboard payments UI and allow Clerk JWT auth ([#57](https://github.com/solana-foundation/solana-developer-platform/issues/57)) ([d617b36](https://github.com/solana-foundation/solana-developer-platform/commit/d617b365ab2a45593a3ec4ad54e26e1f64c08814))
* **playground:** attach selected api key secret for real execution ([a379b10](https://github.com/solana-foundation/solana-developer-platform/commit/a379b108e049a6abfd6b49e737c14ea79dc3cd8a))
* scaffold issuance dashboard phase one ([78defbb](https://github.com/solana-foundation/solana-developer-platform/commit/78defbbeb5e2c6024b7eaef881a0192e08b4d5fe))
* **sdp-web:** refactor create token modal flow (PRO-868) ([ed4d501](https://github.com/solana-foundation/solana-developer-platform/commit/ed4d501bef8dd441cc7770c01041078315ccc707))
* switch signing adapters to solana keychain ([0bae05d](https://github.com/solana-foundation/solana-developer-platform/commit/0bae05ddce083a9d0893a1db22050f1e0684b8fa))
* **web:** add custody setup and provider switch pages ([2170086](https://github.com/solana-foundation/solana-developer-platform/commit/21700861d4fa0c4689a5273bc904f0b10fe70a48))


### Bug Fixes

* add issuance transaction history and idempotency parity ([d160379](https://github.com/solana-foundation/solana-developer-platform/commit/d160379ce293a65a0fd1defe351ce0e0b3f44d44))
* address custody review regressions ([4098761](https://github.com/solana-foundation/solana-developer-platform/commit/40987612b4c33f79a53f6dad3f0db19734cf3faa))
* **api:** close custody/openapi merge blockers ([8f87e2e](https://github.com/solana-foundation/solana-developer-platform/commit/8f87e2ef91959b5769797b77b193b910c8eefebe))
* **api:** handle Coinbase account already_exists and scope account names ([#40](https://github.com/solana-foundation/solana-developer-platform/issues/40)) ([f684970](https://github.com/solana-foundation/solana-developer-platform/commit/f684970e99bd65ad5401ab8ea5580829f8e6f22e))
* **api:** honor project rpc settings in relay target resolution ([d6dc869](https://github.com/solana-foundation/solana-developer-platform/commit/d6dc869964307e3d77136bf078fba1cc8dbb7af3))
* **api:** use org-aware rpc target for wallet signer check ([#39](https://github.com/solana-foundation/solana-developer-platform/issues/39)) ([bf8c330](https://github.com/solana-foundation/solana-developer-platform/commit/bf8c330226e42f83cf9fe833358468c35748a440))
* **auth:** stabilize Clerk token usage in issuance page ([bd3cd09](https://github.com/solana-foundation/solana-developer-platform/commit/bd3cd09dacd56e0c5a4b50aa99c478d4079557e0))
* **ci:** build keychain-coinbase before integration tests ([7a255a7](https://github.com/solana-foundation/solana-developer-platform/commit/7a255a77c8c7269057e7aff419967d197280942f))
* **ci:** emit keychain-coinbase build artifacts and normalize formatting ([521ab4a](https://github.com/solana-foundation/solana-developer-platform/commit/521ab4a0684bce9c14e46e98d2b3cbfc38fab6e6))
* **ci:** gate mosaic fee sponsorship on explicit kora env ([2673240](https://github.com/solana-foundation/solana-developer-platform/commit/26732400b30d93190ce86c6c465f7762a8fe0720))
* **ci:** resolve lint and transaction binding regressions ([7dbb653](https://github.com/solana-foundation/solana-developer-platform/commit/7dbb6537e91a19933cceedce2df3efdca3cfe79b))
* **custody:** require fireblocks credentials in setup flow ([d074476](https://github.com/solana-foundation/solana-developer-platform/commit/d074476590641d9a3cc23eba8f62e7c1d68c91f3))
* **custody:** support Clerk auth and onboarding gating ([e70dc01](https://github.com/solana-foundation/solana-developer-platform/commit/e70dc01a97deb450fb016cc0ad73b328d7202faf))
* export new issuance OpenAPI schema symbols ([7f124ef](https://github.com/solana-foundation/solana-developer-platform/commit/7f124ef61071b1180f7342e1425793f11cdfea2f))
* harden signing and Mosaic mint/freeze ([aca581c](https://github.com/solana-foundation/solana-developer-platform/commit/aca581cf4ca75b26df66665e54ea201c1700839a))
* high-priority API reliability fixes ([bc2b538](https://github.com/solana-foundation/solana-developer-platform/commit/bc2b538b96a9f6a7c253be2b0f74b59ea5b9a5bd))
* **issuance:** correct prepare transaction persistence ([4151c79](https://github.com/solana-foundation/solana-developer-platform/commit/4151c79d106def69ae25fa246851f1cb878e33ab))
* **issuance:** resolve malformed function declarations ([bdeb294](https://github.com/solana-foundation/solana-developer-platform/commit/bdeb294d47b48235f171b62d34d8c32caa19093f))
* **kora:** retry signAndSend on blockhash not found ([dced38e](https://github.com/solana-foundation/solana-developer-platform/commit/dced38ef301c50a5650e35a87adb46a4b4c52047))
* **kora:** stabilize devnet integration blockhash flake ([06fffd9](https://github.com/solana-foundation/solana-developer-platform/commit/06fffd94983c160dfee5281df156cb657c885752))
* **lint:** sort wallets custody imports ([d5420d2](https://github.com/solana-foundation/solana-developer-platform/commit/d5420d258e883ca7e571131a35af8bd19bd14803))
* normalize custody wallet creation errors ([a0c4840](https://github.com/solana-foundation/solana-developer-platform/commit/a0c48406b38f26ba18084afce61b222bdb95bedf))
* normalize custody wallet creation errors ([5b6c846](https://github.com/solana-foundation/solana-developer-platform/commit/5b6c8465d7127e6aaa71cad3a39a90a118ca5d53))
* **payments:** enforce wallet policies on transfers ([749f875](https://github.com/solana-foundation/solana-developer-platform/commit/749f875c03f530d70cd3f10523849154dcd81b71))
* **payments:** route SOL transfer signing through Kora when configured ([0199866](https://github.com/solana-foundation/solana-developer-platform/commit/01998660563643344413e2b89e51ad9bb3c40961))
* **playground:** auto-execute with selected key or session fallback ([72a76c8](https://github.com/solana-foundation/solana-developer-platform/commit/72a76c8c9cd49f6794ebea5fb723166f20da3b8b))
* **playground:** clarify missing secret vs missing key selection ([351b898](https://github.com/solana-foundation/solana-developer-platform/commit/351b8984d28f612c5b662ffc58a9b835128c355b))
* **playground:** fallback to browser origin when api base env is unset ([b45a75b](https://github.com/solana-foundation/solana-developer-platform/commit/b45a75b2791f97b524d39d4c82c2e81fa81f2912))
* **playground:** normalize pasted bearer token and validate api key format ([572ebb6](https://github.com/solana-foundation/solana-developer-platform/commit/572ebb6a6c6086763f5c66ba00d9a9a5e9a5fcd5))
* **playground:** use server api base url for endpoint execution ([473f041](https://github.com/solana-foundation/solana-developer-platform/commit/473f0414c8b31b59d97970297601ed7c8da9848a))
* remove duplicate token transaction response import ([b13bd86](https://github.com/solana-foundation/solana-developer-platform/commit/b13bd86f3cf76fac439ec54898353c06db7654b1))
* resolve biome lint issues ([d546dba](https://github.com/solana-foundation/solana-developer-platform/commit/d546dba0a898fa246e932908f37f5d3a9d7ededf))
* **rpc:** unblock settings test and set triton endpoint ([c986ceb](https://github.com/solana-foundation/solana-developer-platform/commit/c986ceb2643267476848f6f684bba5e4a09e00fa))
* satisfy biome formatter for revokeApiKey signature ([ed0af2c](https://github.com/solana-foundation/solana-developer-platform/commit/ed0af2cda8f8628e1c4eaa027d27acdd09612935))
* **web:** move api key focus handler to client component ([dd81d16](https://github.com/solana-foundation/solana-developer-platform/commit/dd81d162293b8f5af1f72549de7510dce4d94fbc))
* **web:** route RPC settings test through playground proxy ([7d8f7ec](https://github.com/solana-foundation/solana-developer-platform/commit/7d8f7ec9319dda4e8efaae3d77c5d0286ef3477f))


### Performance Improvements

* **wallets:** stream sections with local skeletons and faster entry ([6f4301b](https://github.com/solana-foundation/solana-developer-platform/commit/6f4301b984e79722a15e97547d7e04e8c9ada406))
