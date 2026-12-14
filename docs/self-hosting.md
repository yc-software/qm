# Self-host QM on your computer

Run QM at <http://localhost:8082> on a Mac or x86-64 Linux computer. Docker runs the web app, Postgres and the agent's sandboxes. You don't need a source checkout, domain, email service, Slack workspace or desktop app.

Choose where your prompts go:

- **Hosted model:** the simplest option. Your chats are stored locally, but a provider such as Anthropic, OpenAI or OpenRouter receives prompts and relevant context and may charge for usage.
- **Local model:** [Ollama](#option-b-ollama) runs inference on your computer without a paid API key. Tools can still access the network.

Use a trusted computer. QM core controls Docker through its socket. This setup uses HTTP on localhost, not a public server. For a shared deployment, see [Deploy QM for an organization](./getting-started.md).

## 1. Check your tools

Install [Node.js](https://nodejs.org/en/download) (24.22.1 or newer) and npm (11.10 or newer). Use Docker Engine 28 or newer with Buildx and a local Unix socket:

- **Mac:** install [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/) for your chip, allow the default Docker socket and wait for the engine to start.
- **Linux:** install [Docker Engine](https://docs.docker.com/engine/install/) and the Buildx plugin. Run the steps below as the same user, with access to the local daemon.

In Terminal, check for four versions and `Socket OK`:

```sh
node -v
npm -v
docker version --format '{{.Server.Version}}'
docker buildx version
test -S /var/run/docker.sock && echo 'Socket OK'
```

On Mac, if the socket is missing, enable [the default Docker socket](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/) in Docker Desktop settings and restart Docker.

**Apple silicon:** the QM 0.1.18 core and sandbox images target `linux/amd64`. Check that Docker can run an Intel Linux container before proceeding. Expect `x86_64`:

```sh
docker run --rm --platform linux/amd64 pgvector/pgvector:0.8.1-pg16 uname -m
```

If that fails, check [Docker Desktop's virtualization settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/). With Apple Virtualization Framework, enable Rosetta for x86-64 emulation if available. The steps below were tested on x86-64 Linux, not on Apple silicon.

## 2. Create a personal instance

Start fresh. If `~/my-qm`, a deployment called `personal` or the Docker network `qm-personal` already exists, stop and check what it belongs to. The name `personal` determines the container names, network and saved state used below. These commands pin the tested npm release so the generated files match the instructions.

```sh
mkdir ~/my-qm && cd ~/my-qm
npm exec --yes --package=@yc-software/qm@0.1.18 -- \
  qm init . --org personal --target docker
npm install
```

Before the first start, create the network once. QM publishes its API on port 8080 as well as the web UI on 8082. This [Docker binding](https://docs.docker.com/engine/network/port-publishing/) keeps the API off your LAN.

```sh
docker network create --driver bridge \
  --opt com.docker.network.bridge.host_binding_ipv4=127.0.0.1 qm-personal
```

Open `qm.config.jsonc` in a text editor. Replace the line `"modelProvider": "anthropic",` with this line, including the comma:

```jsonc
  "sandbox": { "backend": "local" },
```

This runs agent commands in local containers and leaves the choice of model for the browser. Keep `publicUrl` set to `http://localhost:8082`.

Replace `you@example.com` with your email. It identifies your account; no email will be sent. Leave `PUBLIC_API_URL` as written: containers use it to reach core, not to open the web page.

```sh
EMAIL='you@example.com'
npm exec qm -- secrets set ADMIN_GRANTS "${EMAIL}:org_admin"
npm exec qm -- secrets set AUTH_ALLOWED_EMAILS "$EMAIL"
npm exec qm -- secrets set PUBLIC_API_URL http://qm-personal-core:8080
npm exec qm -- check
npm exec qm -- doctor
```

Look for `check passed` and `docker prerequisites are ready`. The messages about disabled email and no `modelProvider` are expected. Keep `.env` private: it contains keys needed to read saved credentials.

## 3. Start QM and sign in

Run these from `~/my-qm`. The first start downloads the images and builds the sandbox. Wait for `stack up` before checking the ports and health endpoint.

```sh
DOCKER_DEFAULT_PLATFORM=linux/amd64 npm exec qm -- up
docker port qm-personal-core
curl -fsS http://localhost:8082/healthz
```

Expect `127.0.0.1:8080`, `127.0.0.1:8082` and `{"ok":true}`. If either port listens on `0.0.0.0` or `[::]`, stop with `npm exec qm -- down` and check the network configuration before entering credentials.

```sh
npm exec qm -- admin-login
```

Open the entire link on this computer, check the email address and click **Sign in**. Keep the link private. It works once and expires after five minutes. Run the command again if you need another link.

## 4. Connect one model

### Option A: hosted model

Open [Onboarding](http://localhost:8082/settings/onboarding) and find **Base model**. Choose Anthropic, OpenAI or OpenRouter and a model your API account can use. Paste the provider's API key into **API key**, then click **Validate and connect**. A chat subscription alone isn't an API key. Skip Slack and OAuth setup and [try your first chat](#5-try-your-first-chat).

### Option B: Ollama

Run [Ollama in Docker](https://docs.ollama.com/docker/) on the same network without publishing a model port. This small model is for testing the connection, not demanding tool use. Allow extra disk space and memory: the test used about 4.4 GB of RAM for Ollama. CPU inference can take minutes.

```sh
docker run -d --name qm-ollama --network qm-personal \
  -v qm-ollama:/root/.ollama -e OLLAMA_CONTEXT_LENGTH=32768 \
  ollama/ollama:0.40.22
```

Wait until `docker exec qm-ollama ollama list` shows a table, then download the model:

```sh
docker exec qm-ollama ollama pull qwen3:0.6b
```

In the fresh `qm.config.jsonc`, replace the existing `"env"` line with this block. Allow only the server's exact origin, without `/v1`:

```jsonc
  "env": {
    "auth": { "AUTH_EMAIL_TRANSPORT": "resend" },
    "core": { "PRIVATE_NETWORK_ALLOWED_ORIGINS": "http://qm-ollama:11434" }
  },
```

```sh
cd ~/my-qm
npm exec qm -- check
DOCKER_DEFAULT_PLATFORM=linux/amd64 npm exec qm -- up
```

Open [Models](http://localhost:8082/settings/models) → **Custom providers** → **+ Add provider**. Use `ollama` for the provider ID and `Local Ollama` for the display name. Check the **Protocol** menu:

- **If Ollama is available**, select it. Use `http://qm-ollama:11434` as the base URL. Leave the key and models blank for [native discovery of tool-capable models](./ollama.md).
- **On 0.1.18**, there is no Ollama option. Select **OpenAI Chat Completions** and use `http://qm-ollama:11434/v1` as the base URL. Enter `ollama` as the placeholder API key, not a real secret. Paste this single line into **Models**:

  ```text
  qwen3:0.6b | Qwen 3 | 32768 | 4096 | false
  ```

Click **Save provider**. Once the provider appears in the table, reload the page so the chat picker sees the new model.

To make it the default for new chats, add `"model": "custom/ollama/qwen3:0.6b",` below the `sandbox` line in `qm.config.jsonc`, repeat the `up` command above and refresh the page.

## 5. Try your first chat

Click **Create New Chat** or **New session** in the sidebar. If you see **Replacement model**, select the model you just connected. For Ollama, look for `qwen3:0.6b` or **Qwen 3**. If QM returns to Onboarding, you can still open a chat from the [Models](http://localhost:8082/settings/models) sidebar.

Ask `Reply with just: Hello from QM.` Once you get a reply, try a model with reliable tool support and ask `Run uname -s in my sandbox and tell me what it printed.` Look for a command run and the result `Linux`, even on a Mac: the command runs in a Linux container.

## Stop, restart and back up

You can close Terminal. Keep Docker running and the computer awake for scheduled work. Bookmark <http://localhost:8082>, not the sign-in link.

- **Check:** from `~/my-qm`, run `npm exec qm -- status` or `npm exec qm -- logs core --tail 40`. If startup reports a port conflict, check `docker ps` and free ports 8080 and 8082 before retrying.
- **Stop:** `npm exec qm -- down` keeps the database. If you added Ollama, run `docker stop qm-ollama` separately. Check `docker ps` for remaining sandboxes.
- **Restart:** start Docker, then `docker start qm-ollama` if applicable. From `~/my-qm`, repeat `DOCKER_DEFAULT_PLATFORM=linux/amd64 npm exec qm -- up`. Don't rerun `init` or recreate the network.
- **Back up:** stop QM, copy `~/my-qm` including `.env` and `~/.config/qm/deployments/personal` (under `$XDG_CONFIG_HOME` if set), then [back up the volumes](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes) `qm-personal-pgdata` and `qm-personal-coredata`. Save important sandbox files separately. Encrypt the copies. Avoid `down --purge`, volume deletion and Docker Desktop resets unless you intend to lose data.
