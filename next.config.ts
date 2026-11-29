import type { NextConfig } from "next";

const config: NextConfig = { agentRules: false, serverExternalPackages: ["@node-rs/argon2"] };
export default config;
