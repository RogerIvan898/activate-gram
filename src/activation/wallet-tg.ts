import { createHmac, pbkdf2Sync } from 'node:crypto';
import { beginCell, Cell, contractAddress, storeMessageRelaxed, type ContractProvider, type MessageRelaxed } from '@ton/core';
import { keyPairFromSeed, sign } from '@ton/crypto';

const code = Cell.fromHex('b5ee9c7241010101001a000030ff00209821d7498308b9f240df8085f833d0ed1e20ed53d969427e39');
const subwallet = 0x7fff7f11;

export function walletTgInit(anchor: Uint8Array) {
  const data = beginCell().storeUint(0, 40).storeUint(subwallet, 32).storeBuffer(Buffer.from(anchor)).endCell();
  return { code, data };
}

function deriveKey(words: string[]) {
  const seed = pbkdf2Sync(words.join(' ').normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512');
  let node = createHmac('sha512', 'ed25519 seed').update(seed).digest();
  for (const index of [44, 607, 0]) {
    const child = Buffer.alloc(4);
    child.writeUInt32BE(0x80000000 + index);
    node = createHmac('sha512', node.subarray(32)).update(Buffer.concat([Buffer.alloc(1), node.subarray(0, 32), child])).digest();
  }
  return keyPairFromSeed(node.subarray(0, 32));
}

export class WalletTg {
  readonly init;
  readonly address;
  constructor(readonly anchor: Buffer, readonly publicKey: Buffer) {
    this.init = walletTgInit(anchor);
    this.address = contractAddress(0, this.init);
  }

  static fromWords(words: string[]) {
    if (words.length !== 12 && words.length !== 24) return;
    const anchor = deriveKey(words.slice(0, 12));
    const keys = words.length === 12 ? anchor : deriveKey(words.slice(12));
    return { wallet: new WalletTg(anchor.publicKey, keys.publicKey), keys };
  }

  async getSeqno(provider: ContractProvider) {
    const key = (await provider.get('get_public_key', [])).stack.readBigNumber();
    if (key !== BigInt('0x' + this.publicKey.toString('hex'))) throw new Error('WalletTg signing key mismatch');
    return (await provider.get('seqno', [])).stack.readNumber();
  }

  createTransfer(args: { seqno: number; timeout: number; secretKey: Buffer; messages: MessageRelaxed[]; sendMode: number }) {
    const [message] = args.messages;
    if (!message || args.messages.length !== 1) throw new Error('Expected one activation transfer');
    const payload = beginCell().storeUint(0x63896e75, 32).storeUint(subwallet, 32)
      .storeUint(args.timeout, 32).storeUint(args.seqno, 32).storeUint(args.sendMode, 8)
      .storeRef(beginCell().store(storeMessageRelaxed(message))).endCell();
    return beginCell().storeBuffer(sign(payload.hash(), args.secretKey)).storeSlice(payload.beginParse()).endCell();
  }

  send(provider: ContractProvider, body: Cell) { return provider.external(body); }
}
