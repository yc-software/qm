const form = window.document.querySelector("form");
const help = window.document.querySelector("#url-help");
const url = window.document.querySelector("#url");
const workspace = window.document.querySelector("#workspace");
const other = window.document.querySelector("#other");
const button = form.querySelector("button");
const status = window.document.querySelector("#login-status");
const error = window.document.querySelector("#error");
let known = "";

function askForWorkspace() {
  known = "";
  workspace.hidden = false;
  other.hidden = true;
  url.required = true;
  help.textContent = "Enter the web address you use to open QM.";
}

window.qm.onLoginStatus((message) => {
  status.textContent = message;
});
window.qm
  .currentInstance()
  .then((result) => {
    status.textContent = result.status;
    if (!result.url) return askForWorkspace();
    known = result.url;
    url.value = known;
    other.hidden = false;
    help.textContent = `Continue in your browser to sign in to ${new URL(known).host}.`;
    button.focus();
  })
  .catch((reason) => {
    askForWorkspace();
    error.textContent = reason.message;
  });
other.addEventListener("click", () => {
  askForWorkspace();
  url.focus();
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  url.removeAttribute("aria-invalid");
  error.textContent = "";
  try {
    const result = known ? await window.qm.continue() : await window.qm.connect(url.value.trim());
    if (result.error) {
      error.textContent = result.error;
      if (!known) {
        url.setAttribute("aria-invalid", "true");
        url.focus();
      }
    }
  } catch (reason) {
    error.textContent = reason.message;
  } finally {
    button.disabled = false;
  }
});
