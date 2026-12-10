// Load the bundled native library from an installed edifabric-x12 package and check every 2.0.0 function on it.
// Run it from a project that installed edifabric-x12, not from this repository. EDIFABRIC_SAMPLES is the
// repository folder with map/model837P.json and edi/837p.txt. Uses the demo serial unless EDIFABRIC_SERIAL is
// set: one token and a few parses, inside its daily quota. EDIFABRIC_X12_LIB checks a library that isn't bundled.
'use strict';

const fs = require('fs');
const path = require('path');
const ef = require('edifabric-x12');

const library = ef.loadLibrary();
const expected = `x12-${process.platform}-${process.arch}`;
if (!library.path.includes(expected) && !process.env.EDIFABRIC_X12_LIB) {
    throw new Error(`expected the library from @edifabric/${expected}, loaded ${library.path}`);
}
console.log(`loaded ${library.path}`);
const version = ef.getAppVersion();
console.log(`getAppVersion -> ${version}`);
if (version < 200) throw new Error(`expected ediFabric Native 2.0.0 or later, got ${version}`);

// The license check uses OpenSSL on Linux, which loading alone doesn't: a clash with Node's own OpenSSL showed up only here.
ef.ensureToken(process.env.EDIFABRIC_SERIAL || 'bd96a836feca45cb91c86ee65d281f52', 3600);
console.log('ensureToken -> ok');

const samples = process.env.EDIFABRIC_SAMPLES;
if (!samples) throw new Error('Set EDIFABRIC_SAMPLES to the folder with map/ and edi/.');

function expect(condition, what) {
    if (!condition) throw new Error(`FAILED: ${what}`);
    console.log(`ok: ${what}`);
}

function expectThrow(call, test, what) {
    try {
        call();
    } catch (error) {
        expect(test(error), what);
        return;
    }
    throw new Error(`FAILED: ${what} threw nothing`);
}

// Models by value: the sample model, so nothing is downloaded.
ef.addModel(fs.readFileSync(path.join(samples, 'map', 'model837P.json')));
expect(ef.countModels() > 0, 'addModel, countModels');
const edi = fs.readFileSync(path.join(samples, 'edi', '837p.txt'));

// Typed numbers, then buildWithModels back to the same EDI.
const typed = JSON.stringify({ json: { typed_numbers: true } });
const parsed = ef.parse(edi, ef.ParseMode.JSON_VALIDATE, typed);
const transactions = parsed.output.slice(0, parsed.offset);
expect(transactions.replace(/ /g, '').includes('"TotalClaimChargeAmount_02":100,'), 'parse with typed numbers');
const rebuilt = ef.buildWithModels(transactions, '\n');
const clean = (text) => text.replace(/\r/g, '').trim();
expect(clean(rebuilt) === clean(edi.toString('utf8')), 'buildWithModels round trip');

// parseStream gives the same output as parse, in blocks; an error in the sink stops it and is thrown again.
const blocks = [];
const streamed = ef.parseStream(edi, (block) => blocks.push(block), ef.ParseMode.JSON_VALIDATE, typed);
const all = Buffer.concat(blocks);
expect(all.toString('utf8') === parsed.output && streamed.length === all.length, 'parseStream == parse');
expectThrow(() => ef.parseStream(edi, () => { throw new RangeError('disk full'); }),
    (error) => error instanceof RangeError, 'parseStream throws the sink\'s error');

// Two split sessions open at once, stepped in turn.
const splitConfig = JSON.stringify({ split: { segment_id: 'LX', segment_depth: 6, loop_id: '2400' } });
const first = ef.openSplit(edi, ef.ParseMode.JSON, splitConfig);
const second = ef.openSplit(edi, ef.ParseMode.JSON, splitConfig);
const counts = [0, 0];
let done = [false, false];
while (!done[0] || !done[1]) {
    [first, second].forEach((session, index) => {
        if (done[index]) return;
        const step = session.next();
        if (step.payload.length > 0) counts[index] += 1;
        done[index] = step.isLast;
    });
}
first.close();
second.close();
expect(counts[0] > 0 && counts[0] === counts[1], `two split sessions at once (${counts})`);

// A merge by the models gives the segments buildWithModels gives.
const merge = ef.openMergeWithModels(transactions);
const merged = Buffer.concat([...merge]).toString('utf8');
merge.close();
expect(merged === ef.buildWithModels(transactions), 'openMergeWithModels');
expectThrow(() => merge.next(), (error) => /closed/.test(error.message), 'a closed session can\'t be used');

ef.clearModels();
expect(ef.countModels() === 0, 'clearModels');
expectThrow(() => ef.removeModel('837'), (error) => error.code === ef.ErrorCode.MODEL_NOT_FOUND,
    'removeModel of a key never added -> 642');
console.log('smoke test passed');
