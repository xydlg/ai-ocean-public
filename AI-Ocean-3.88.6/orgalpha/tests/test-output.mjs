import {resolve} from 'node:path';
import {releaseVersion} from '../src/orgalpha/version.mjs';

export const testOutput = resolve(import.meta.dirname, '../../../outputs', releaseVersion + '-dev', 'orgalpha');
