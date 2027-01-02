# Tagging E2B requests as qm

Maksim here, working with E2B on integrations. This is a request from E2B, short one.

E2B wants to see how many sandboxes each integration starts. The SDK has one call for that, `ConnectionConfig.setIntegration("<name>/<version>")`, which appends a token to the User-Agent of every request to the E2B API. It is left out of the end-user docs because end users gain nothing from calling it, but it is meant for integrations; E2B's own packages and NeMo Gym already call it.

qm loads the e2b SDK in one place, `loadSdk` in `src/sandbox/e2b-client.ts`, and both agent computers and apps deployed on E2B go through it. So the change is one call there, the first time the SDK loads, with the version from `package.json`:

```
POST /v2/sandboxes    e2b-js-sdk/2.51.0 qm/0.1.0
```

No settings, schema or behavior change, and nothing about the user or the workspace is sent: the token is the same for every qm install. Since the root `package.json` stays at `0.1.0`, E2B will see qm usage but not which qm commit; that is enough for what E2B needs.
