import { hostReturnTest } from "./host-return-fixture.ts";

hostReturnTest(
  "a visitor sent by the chat host to connect an app goes back to the host once the connection is verified",
  {
    host: "http://localhost",
    returns: true,
    afterAppConnection: true,
  },
);
