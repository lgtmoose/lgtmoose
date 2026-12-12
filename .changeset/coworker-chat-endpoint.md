---
---

The coworker stack serves Slack's events and interactivity at its SlackEventsUrl and SlackInteractionsUrl outputs. The endpoint verifies each request, queues the turn and wakes the worker. The chat secret needs `slack.signingSecret`.
