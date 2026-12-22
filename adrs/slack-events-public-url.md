# A separate URL for Slack to call bots on

We run QM on a private network, so `PUBLIC_WEB_URL` is only reachable over our VPN.

When we add a Slack app to a bot, QM gives Slack that same URL for events. Slack can't reach it, so the bot shows as connected and can post, but never answers anyone. Nothing in QM tells you why.

We put `/slack/events/app/*` on a public host, and now have to edit the URLs by hand in Slack for every new bot. We can't point `PUBLIC_WEB_URL` at that host, because sign-in and links use it too.

What we'd like: an optional setting, something like `SLACK_EVENTS_PUBLIC_URL`, used only for the event and interactivity URLs. If it's not set, nothing changes. The OAuth redirect can stay as is, since that's just the user's browser.
