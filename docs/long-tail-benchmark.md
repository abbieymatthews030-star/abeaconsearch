# Long-tail query benchmark

December 24, 2026. Five groups of six cover technical manuals, local history, datasets, legacy computing and archival media. These are candidate difficult questions. Google was not tested.

Run from the repository root with Node and tsx. Each pass sends 30 public requests sequentially, stops on HTTP 429 and writes JSON lines to stdout.

    node --import tsx examples/benchmark-long-tail.mjs
    node --import tsx examples/benchmark-long-tail.mjs --focused

The first two counts measure returned links from the public /api/query endpoint with limit 5. Two timed-out requests were retried and the Apple II query was rerun after preserving the verb read. Replay passes the returned titles, URLs and truncated snippets through the local runUniversalSearch function using one simulated fast provider. It supplies results for the original and first variant only, preferring the baseline when both strings match. This cannot measure full provider recall or production performance.

| # | Question | First variant | Original | Focused | Replay |
|---|---|---|---:|---:|---:|
| 1 | Where can I find the Fairlight CMI IIx channel card schematic | Fairlight CMI IIx channel card schematic | 0 | 0 | 0 |
| 2 | Does anyone have a scan of the Microbee 32IC service manual | Microbee 32IC service manual | 0 | 0 | 0 |
| 3 | Where can I download the Apricot F1 keyboard protocol documentation | Apricot F1 keyboard protocol documentation | 0 | 0 | 0 |
| 4 | How do I find the pinout for a DEC LK201 keyboard | pinout for a DEC LK201 keyboard | 0 | 1 | 1 |
| 5 | Can anyone point me to the original Acorn Atom technical manual | original Acorn Atom technical manual | 0 | 0 | 0 |
| 6 | Which archive has the Roland S-50 disk format specification | Roland S-50 disk format specification | 0 | 0 | 0 |
| 7 | Where can I find the 1932 Sydney tram timetable for Watsons Bay | 1932 Sydney tram timetable for Watsons Bay | 0 | 0 | 0 |
| 8 | Is there a map of the old Burrinjuck construction railway | map of the old Burrinjuck construction railway | 0 | 0 | 0 |
| 9 | Does anyone have photos of the demolished Enfield tram depot | photos of the demolished Enfield tram depot | 0 | 1 | 0 |
| 10 | Where can I see the 1891 Sands directory for Newtown | 1891 Sands directory for Newtown | 0 | 1 | 1 |
| 11 | Which newspaper reported the 1927 Dorrigo railway opening | Which newspaper reported the 1927 Dorrigo railway opening | 0 | 0 | 0 |
| 12 | Where can I find plans of the original Glebe Island Bridge | plans of the original Glebe Island Bridge | 0 | 0 | 0 |
| 13 | How can I get raw rainfall observations for Wilcannia in 1902 | raw rainfall observations for Wilcannia in 1902 | 0 | 0 | 0 |
| 14 | Where can I download the 1976 Australian census collector district maps | 1976 Australian census collector district maps | 0 | 0 | 0 |
| 15 | Is there a machine readable list of discontinued NSW railway stations | machine readable list of discontinued NSW railway stations | 0 | 0 | 0 |
| 16 | Where can I find the original SEIFA 1986 technical paper | original SEIFA 1986 technical paper | 0 | 0 | 0 |
| 17 | Which archive holds historical tide gauge data for Fort Denison | historical tide gauge data for Fort Denison | 0 | 3 | 1 |
| 18 | Can I download the old CSIRO soil survey maps for Wagga Wagga | old CSIRO soil survey maps for Wagga Wagga | 0 | 0 | 0 |
| 19 | Why does my Amiga 500 show a green screen after a RAM upgrade | Why does my Amiga 500 show a green screen after a RAM upgrade | 0 | 0 | 0 |
| 20 | How do I read a 5.25 inch Apple II disk with a Greaseweazle | How do I read a 5.25 inch Apple II disk with a Greaseweazle | 0 | 0 | 0 |
| 21 | Is there a way to convert WordStar 4 files to UTF-8 | convert WordStar 4 files to UTF-8 | 0 | 1 | 0 |
| 22 | How can I recover drawings from ClarisWorks 3 on Linux | How can I recover drawings from ClarisWorks 3 on Linux | 0 | 0 | 0 |
| 23 | Does anyone know how to open a Lotus Improv .imp file | open a Lotus Improv .imp file | 0 | 4 | 3 |
| 24 | Where can I find a driver for the HP ScanJet 4c on Linux | driver for the HP ScanJet 4c on Linux | 0 | 3 | 1 |
| 25 | Which library has a digitised copy of The Bulletin Christmas issue 1886 | Bulletin Christmas issue 1886 | 0 | 0 | 0 |
| 26 | Where can I listen to field recordings of the Paradise Parrot | field recordings of the Paradise Parrot | 0 | 0 | 0 |
| 27 | Does anyone have a scan of the 1983 Dick Smith electronics catalogue | 1983 Dick Smith electronics catalogue | 0 | 4 | 3 |
| 28 | Where can I find an archived copy of the GeoCities Area51 neighbourhood index | archived copy of the GeoCities Area51 neighbourhood index | 0 | 0 | 0 |
| 29 | Is there a transcript of the first ABC radio broadcast in 1932 | transcript of the first ABC radio broadcast in 1932 | 1 | 0 | 0 |
| 30 | Where can I read the original paper describing the Wollemi pine | original paper describing the Wollemi pine | 0 | 0 | 0 |

## Reading the results

The original pass had links for 1 of 30 questions, the focused pass for 8, and local replay for 6. Link counts do not establish answer quality. The [LK201 interface](https://www.netbsd.org/docs/Hardware/Machines/DEC/lk201.html) and [1983–84 catalogue](https://archive.org/details/dick-smith-wholesale-catalogue-1983-84) are promising direct matches. The Newtown result describes a mission home. The HP result is an Epson support thread. The ABC baseline video did not survive replay. Review source relevance before treating any count as a solved question.

## Operational settings

Cloudflare shares per-address fixed windows of 10 requests per 10 seconds and 60 per minute across search, query, answer, images, plate lookups and Tor browsing. Each in-memory map holds up to 10,000 addresses. When full with active windows, new addresses receive 429 until a slot expires. Restarting the Durable Object resets the counters. Shared networks can hit the same limits.

Fastify defaults to the socket address. Set BEACON_TRUST_PROXY=true only when the server is exclusively behind a trusted proxy that sets the client address and protocol. The Cloudflare container enables this and replaces the forwarded chain. Other reverse-proxy deployments should review this setting before rollout.
