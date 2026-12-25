import {generateKeyPairSync, sign} from 'node:crypto';

function der(tag, ...fields) {
  const body = Buffer.concat(fields);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

export function tlsIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const sequence = (...fields) => der(0x30, ...fields);
  const oid = hex => der(0x06, Buffer.from(hex, 'hex'));
  const integer = value => der(0x02, Buffer.from([value]));
  const time = hours => der(0x18, Buffer.from(new Date(Date.now() + hours * 3_600_000).toISOString()
    .slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('127.0.0.1')))));
  const algorithm = sequence(oid('2b6570'));
  const san = sequence(oid('551d11'), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const ca = sequence(oid('551d13'), der(0x04, sequence(der(0x01, Buffer.from([0xff])))));
  const certificate = sequence(der(0xa0, integer(2)), integer(1), algorithm, name, sequence(time(-1), time(2)), name,
    publicKey.export({type: 'spki', format: 'der'}), der(0xa3, sequence(san, ca)));
  const bytes = sequence(certificate, algorithm, der(0x03, Buffer.from([0]), sign(null, certificate, privateKey)));
  const lines = bytes.toString('base64').match(/.{1,64}/gu);
  return {key: privateKey.export({type: 'pkcs8', format: 'pem'}),
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`};
}
