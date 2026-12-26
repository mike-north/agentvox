/**
 * Whether the program at the other end of a loopback TCP connection runs as the bridge's own user.
 *
 * The bridge's TCP port is reachable by every account on the machine, and nothing a request says
 * (its `Host`, its `Origin`, the surface it declares) proves who sent it. The operating system does
 * know which user holds the connection's other end, so that is what decides. This module answers
 * only that question for one connection; refusing a request on the answer is the router's job.
 *
 * Fails closed where the platform can answer: a connection that cannot be found, or a lookup that
 * fails, is not the user's. {@link peerOwnerSupported} says which platforms can answer.
 *
 * It separates accounts, not programs: another process of the same user passes, and so does
 * anything that user runs which relays for someone else, such as an SSH port forward.
 *
 * @see https://man7.org/linux/man-pages/man5/proc_net.5.html (`/proc/net/tcp`: addresses, uid, inode)
 * @see https://github.com/apple-oss-distributions/lsof (`-F` field output; `-a` ANDs the selections)
 */
import { readFile } from "node:fs/promises";
import { execRunCommand, type RunCommand } from "../claude/run-command.js";

/** The two ports that identify a loopback connection to the bridge. */
export interface PeerConnection {
  /** The port the client connected from. */
  readonly peerPort: number;
  /** The port the bridge listens on. */
  readonly bridgePort: number;
}

/** The machine the check asks; the real one's values in production. */
export interface PeerOwnerHost {
  readonly platform: NodeJS.Platform;
  /** The uid the bridge runs as, which the peer must share. */
  readonly uid: number;
  /** Runs `lsof` on macOS. It only reads, so one still running when the bridge exits is harmless. */
  readonly runCommand?: RunCommand;
  /** Reads a `/proc/net` table on Linux. */
  readonly readTable?: (path: string) => Promise<string>;
}

/** Whether `platform` can say which user holds a connection's other end: macOS and Linux. */
export function peerOwnerSupported(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "linux";
}

/** Whether the client end of `connection`, both ends on 127.0.0.1, is held by the bridge's user. */
export async function peerIsSameUser(connection: PeerConnection, host: PeerOwnerHost): Promise<boolean> {
  try {
    return host.platform === "darwin" ? await heldPerLsof(connection, host) : await heldPerProc(connection, host);
  } catch {
    return false;
  }
}

/**
 * Without root, macOS shows `lsof` only the user's own processes, and `-u` narrows it to them under
 * root too, so the client's end appears only when the user holds it. It exits non-zero, and so
 * rejects, when nothing matches.
 */
async function heldPerLsof({ peerPort, bridgePort }: PeerConnection, { uid, runCommand = execRunCommand }: PeerOwnerHost): Promise<boolean> {
  const listed = await runCommand("/usr/sbin/lsof", [
    "-nP", "-a", "-u", String(uid), `-iTCP@127.0.0.1:${String(peerPort)}`, "-Fn",
  ]);
  return listed.split("\n").includes(`n127.0.0.1:${String(peerPort)}->127.0.0.1:${String(bridgePort)}`);
}

/** 127.0.0.1 as each table spells it: little-endian words; an IPv6 socket holds it IPv4-mapped. */
const PROC_TABLES = [
  { path: "/proc/net/tcp", loopback: "0100007F" },
  { path: "/proc/net/tcp6", loopback: "0000000000000000FFFF00000100007F" },
] as const;

/** Positions of a `/proc/net/tcp` row's fields, split on whitespace. */
const PROC_FIELD = { local: 1, remote: 2, uid: 7, inode: 9 } as const;

/**
 * Linux lists every connection with the uid holding it. A row without an inode is a connection its
 * program already closed; the kernel reports those as uid 0 whoever held them, so they prove nothing.
 */
async function heldPerProc({ peerPort, bridgePort }: PeerConnection, { uid, readTable = readText }: PeerOwnerHost): Promise<boolean> {
  for (const { path, loopback } of PROC_TABLES) {
    // A machine with IPv6 turned off has no second table.
    const table = await readTable(path).catch(() => "");
    const local = `${loopback}:${hexPort(peerPort)}`;
    const remote = `${loopback}:${hexPort(bridgePort)}`;
    for (const line of table.split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (fields[PROC_FIELD.local] !== local || fields[PROC_FIELD.remote] !== remote) continue;
      return fields[PROC_FIELD.uid] === String(uid) && fields[PROC_FIELD.inode] !== "0";
    }
  }
  return false;
}

function hexPort(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}
