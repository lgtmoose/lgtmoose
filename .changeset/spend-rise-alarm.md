---
"lgtmoose": minor
---

On AWS, a new alarm, `SpendRiseAlarm`, goes off when a day's estimated review spend passes both $50 and three times the recent daily average, with a monthly cap or without. It notifies the address or topic in `alarms`, stops no review, and adds about $0.40 a month. Docker compose doesn't have it. See [A sudden rise in spend](https://github.com/lgtmoose/lgtmoose/blob/main/docs/costs.md#a-sudden-rise-in-spend).
