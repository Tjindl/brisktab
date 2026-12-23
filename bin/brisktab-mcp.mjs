#!/usr/bin/env node
import { BrisktabMcpServer } from '../server/mcp-server.mjs';

const server = new BrisktabMcpServer();
server.start();
