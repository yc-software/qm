const form = window.document.querySelector("form");
const email = window.document.querySelector("#email");
const help = window.document.querySelector("#email-help");
const url = window.document.querySelector("#url");
const workspace = window.document.querySelector("#workspace");
const other = window.document.querySelector("#other");
const browser = window.document.querySelector("#browser");
const button = form.querySelector("button");
const buttonLabel = window.document.querySelector(".button-label");
const status = window.document.querySelector("#login-status");
const error = window.document.querySelector("#error");
let known = "";

function askForWorkspace() {
  workspace.hidden = false;
  other.hidden = true;
  url.required = true;
}

window.qm.onLoginStatus((message) => {
  status.textContent = message;
});
window.qm
  .currentInstance()
  .then((result) => {
    known = result.url;
    url.value = result.url;
    if (known) help.textContent = `We'll email you a link that opens ${new URL(known).host} on this Mac.`;
    else askForWorkspace();
    status.textContent = result.status;
  })
  .catch((reason) => {
    error.textContent = reason.message;
  });
other.addEventListener("click", () => {
  askForWorkspace();
  url.focus();
});
browser.addEventListener("click", async () => {
  error.textContent = "";
  const result = await window.qm.connect(url.value.trim() || known);
  if (result.error) error.textContent = result.error;
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  buttonLabel.textContent = "Sending…";
  email.removeAttribute("aria-invalid");
  url.removeAttribute("aria-invalid");
  error.textContent = "";
  try {
    const result = await window.qm.emailSignIn(email.value.trim(), workspace.hidden ? "" : url.value.trim());
    browser.hidden = !result.ok || result.browser;
    if (result.error) {
      error.textContent = result.error;
      const field = result.field === "url" ? url : email;
      field.setAttribute("aria-invalid", "true");
      field.focus();
    }
  } catch (reason) {
    error.textContent = reason.message;
  } finally {
    button.disabled = false;
    buttonLabel.textContent = "Email me a sign-in link";
  }
});
