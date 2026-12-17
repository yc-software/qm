import { hostReturnTest } from "./host-return-fixture.ts";

hostReturnTest("configured Slack returns to the host", { host: "http://localhost", returns: true, flow: "install" });
