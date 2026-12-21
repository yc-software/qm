import { hostReturnTest } from "./host-return-fixture.ts";

hostReturnTest("a return address that is not on a chat host is ignored and the visitor stays in QM", {
  host: "https://chat.example",
  returns: false,
});
