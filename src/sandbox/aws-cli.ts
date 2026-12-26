const AWS_CLI_VERSION = "2.39.7";
const AWS_CLI_SHA256 = "707a900fde102f486d92e79f979493c747f475b9e2b94f2a42687d5d95129fb7";

export const AWS_CLI_INSTALL =
  `curl -fsSL -o /tmp/awscliv2.zip https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_CLI_VERSION}.zip` +
  ` && echo "${AWS_CLI_SHA256}  /tmp/awscliv2.zip" | sha256sum -c -` +
  " && unzip -q /tmp/awscliv2.zip -d /tmp && /tmp/aws/install && rm -rf /tmp/aws /tmp/awscliv2.zip && aws --version";
