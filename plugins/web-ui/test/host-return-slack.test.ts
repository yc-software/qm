import { hostReturnTest } from "./host-return-fixture.ts";

hostReturnTest("a visitor sent by the chat host to link Slack goes back to the host once the account is linked", {
  host: "http://localhost",
  returns: true,
});
