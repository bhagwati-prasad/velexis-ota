# PKFare fixtures

The answers of PKFare's sandbox that [`pnpm pkfare:record`](../README.md#record-a-fixture-from-pkfares-sandbox) recorded and scrubbed (task X-056). X-057 records the set, adds its manifest and the fixture scan, and X-058's fake server answers from it. A file here is written by the recorder only: never by hand, never edited after recording.

## Layout

```text
fixtures/
  <folder>/               the operation's fixture folder: shopping, precise-pricing, penalty, ancillary-pricing,
                          precise-booking, order-pricing, order-detail, cancel-order, ticketing, wallet-balance,
                          modify-order-status
    <scenario>.json       success, or the name given with --scenario (balance-not-enough, issued, …)
```

The folder of each operation is in `PKFARE_OPERATIONS` (`src/record.ts`) and the [package README](../README.md#operations-and-versions).

## File format

```json
{
  "fixture": {
    "operation": "shopping",
    "scenario": "success",
    "source": "recorded",
    "date": "2027-01-02",
    "scrubbed": true,
    "path": "/json/shoppingV10",
    "signature": "legacy",
    "description": "Recorded with Shopping (POST /json/shoppingV10) from api.pkfare.com and scrubbed by the allow-list of src/scrub.ts."
  },
  "status": 200,
  "durationMs": 812,
  "body": { "errorCode": "0", "errorMsg": "ok", "data": { … } }
}
```

| Field | Rule |
|---|---|
| `fixture.operation` | The folder name |
| `fixture.scenario` | The file name without `.json` |
| `fixture.source` | Always `recorded` |
| `fixture.date` | The day it was recorded, in UTC, `YYYY-MM-DD` |
| `fixture.scrubbed` | Always `true`: only the fields of the operation's allow-list keep their value |
| `fixture.path` | The path the request went to: the version recorded |
| `fixture.signature` | The signature mode of the run, `legacy` or `v2`: which mode the sandbox accepted (PKF-007) |
| `status` | The answer's HTTP status |
| `durationMs` | The response time in milliseconds, from sending to the end of the answer |
| `body` | The answer after scrubbing: a field off the allow-list holds `"scrubbed"`, `0` or `false`; an empty string and `null` stay |

No file holds a key, a sign, a secret, a signature, a partner id, a key id, a document number, a card number or a real traveller's name or contact: the recorder searches the file before it writes it, and the travellers it sent were synthetic (the lead's ruling G12).
