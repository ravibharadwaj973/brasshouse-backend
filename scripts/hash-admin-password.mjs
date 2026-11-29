import { hash, Algorithm } from "@node-rs/argon2";

if (process.stdin.isTTY) {
  console.error("Pipe a password into this command using the hidden-input example in README.md.");
  process.exitCode = 1;
} else {
  process.stdin.setEncoding("utf8");
  let password = "";
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 302) break;
  }
  password = password.replace(/\r?\n$/, "");
  if (password.length < 15 || password.length > 300 || /[\r\n\0]/.test(password)) {
    console.error("Enter a password between 15 and 300 characters on one line.");
    process.exitCode = 1;
  } else {
    const digest = await hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
    console.log("ADMIN_PASSWORD_HASH=" + Buffer.from(digest).toString("base64url"));
  }
}
