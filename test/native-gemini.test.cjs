'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { buildNativeGeminiBody, createNativeGeminiHandler, wrapToolMetadata } = require('../src/native-gemini.cjs');
const fixture = { model: 'gemini-4-argon', chat_completion_source: 'makersuite', max_tokens: 1024, messages: [{role:'user',content:'Hello'}] };
const runtime = { async getNativeGeminiHelpers() { return { GEMINI_SAFETY: [{category:'safe'}], VERTEX_SAFETY: [], convertGooglePrompt(messages) { return { contents: messages.map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: message.tool_calls ? message.tool_calls.map(call => ({functionCall:{name:call.function.name,args:{}},thoughtSignature:call.signature})) : message.tool_call_id ? [{functionResponse:{name:'test',response:{}}}] : [{text:message.content}] })), system_instruction:{parts:[]} }; } }; } };
test('Argon thinking configuration and continuation preserve requested cap', async () => {
    const body = await buildNativeGeminiBody({...fixture, type:'continue', reasoning_effort:'medium',include_reasoning:true,temperature:0.2,top_p:0.1, messages:[{role:'assistant',content:'Before'}]},runtime);
    assert.deepEqual(body.generationConfig,{maxOutputTokens:1024,thinkingConfig:{includeThoughts:true,thinkingLevel:'MEDIUM'}});
    assert.equal(body.contents[0].parts[0].text,'Before'); assert.equal(body.contents[1].role,'user');
    assert.deepEqual((await buildNativeGeminiBody({...fixture,reasoning_effort:'auto'},runtime)).generationConfig.thinkingConfig,{includeThoughts:false});
    await assert.rejects(buildNativeGeminiBody({...fixture,max_tokens:1048577},runtime),/token limit/);
});
test('tool signatures restore original IDs after host randomization', async () => {
    const wrapped = wrapToolMetadata({candidates:[{content:{parts:[{functionCall:{id:'original',name:'test',args:{}},thoughtSignature:'opaque'},{text:'text',thoughtSignature:'plain'}]}}]});
    const parts=wrapped.candidates[0].content.parts;
    assert.equal(parts[1].thoughtSignature,'plain');
    const body = await buildNativeGeminiBody({...fixture,messages:[{role:'assistant',tool_calls:[{id:'random',signature:parts[0].thoughtSignature,function:{name:'test',arguments:'{}'}}]},{role:'tool',tool_call_id:'random',content:'ok'}]},runtime);
    assert.equal(body.contents[0].parts[0].functionCall.id,'original'); assert.equal(body.contents[0].parts[0].thoughtSignature,'opaque'); assert.equal(body.contents[1].parts[0].functionResponse.id,'original');
});
function request(body,user={directories:{root:'test'}}) { return Object.assign(new EventEmitter(),{body,user}); }
function response() { return Object.assign(new EventEmitter(),{status(value){this.statusCode=value;return this;},json(value){this.data=value;return this;},setHeader(){}}); }
test('handler refuses unauthenticated and forged proxy destinations before fetch', async () => {
    let fetched=false; const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:()=>{fetched=true;}});
    for (const reverse_proxy of ['http://example.com/proxy/a','http://127.0.0.1:1234/proxy/a?x=1','http://127.0.0.1:1234/proxy/../a','http://127.0.0.1:1234/proxy/a/extra']) { const res=response(); await handler(request({...fixture,reverse_proxy,proxy_password:'private'}),res); assert.equal(res.statusCode,400); assert.doesNotMatch(JSON.stringify(res.data),/private|example/); }
    const res=response(); await handler(request(fixture,null),res); assert.equal(res.statusCode,401);assert.equal(fetched,false);
});
test('handler sends canonical private target and redacts upstream errors', async () => {
    let seen; const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async(url,options)=>{seen={url,options};return {ok:false,status:429};}});
    const res=response();await handler(request({...fixture,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}),res);
    assert.equal(seen.url.pathname,'/proxy/ticket/v1beta/models/gemini-4-argon:generateContent');assert.equal(seen.url.searchParams.get('key'),'private');assert.equal(res.statusCode,429);assert.doesNotMatch(JSON.stringify(res.data),/private|127/);
});
test('nonstream retains tool-only response and reasoning metadata', async () => {
    const data={candidates:[{content:{role:'model',parts:[{thought:true,text:'think'},{functionCall:{id:'id',name:'test',args:{}}}]}}],usageMetadata:{totalTokenCount:4}};
    const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:true,json:async()=>data})});const res=response();
    await handler(request({...fixture,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}),res);assert.equal(res.data.choices[0].message.content,'');assert.equal(res.data.responseContent.parts[0].text,'think');assert.equal(res.data.usageMetadata.totalTokenCount,4);
});
test('actual host converter fixture preserves separate signed assistant parts and media', async t => {
    const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
    const filename=path.resolve(__dirname,'../../SillyTavern-1.18.0/src/prompt-converters.js');
    if (!fs.existsSync(filename)) return t.skip('Optional host source fixture is unavailable');
    const source=fs.readFileSync(filename,'utf8');
    const start=source.indexOf('export function convertGooglePrompt(');const end=source.indexOf('\n/**',start);
    assert.ok(start>=0 && end>start);
    const converter=vm.runInNewContext('('+source.slice(start,end).replace('export function','function')+')',{enableThoughtSignatures:true,GEMINI_MEDIA_RESOLUTION:{},tryParse:JSON.parse});
    const actual={async getNativeGeminiHelpers(){return {convertGooglePrompt:converter,GEMINI_SAFETY:[],VERTEX_SAFETY:[]};}};
    const body=await buildNativeGeminiBody({...fixture,messages:[{role:'user',content:'same'},{role:'assistant',content:'same',signature:'one'},{role:'assistant',content:[{type:'text',text:'same'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}],signature:'two'},{role:'user',content:'next'}]},actual);
    assert.equal(body.contents[0].parts[0].thoughtSignature,undefined);
    const signed=body.contents[1].parts.filter(part=>part.thoughtSignature);
    assert.deepEqual(JSON.parse(JSON.stringify(signed.map(part=>[part.text,part.thoughtSignature]))),[['same','one'],['same','two']]);
    assert.ok(body.contents[1].parts.some(part=>part.inlineData?.data==='AAAA'));
    assert.doesNotMatch(JSON.stringify(body),/STPG/);
});

test('stream wraps tool metadata, preserves text signatures and aborts on disconnect', async () => {
    const {Writable}=require('node:stream');
    const frames=[{candidates:[{content:{parts:[{text:'answer',thoughtSignature:'plain'}]}}]},{candidates:[{content:{parts:[{functionCall:{id:'original',name:'test',args:{}},thoughtSignature:'opaque'}]}}]}];
    const encoded=Buffer.from(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join(''));
    let signal;const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async(_url,options)=>{signal=options.signal;return {ok:true,body:new ReadableStream({start(controller){controller.enqueue(encoded.subarray(0,19));controller.enqueue(encoded.subarray(19));controller.close();}})};}});
    const chunks=[];const res=new Writable({write(chunk,_encoding,callback){chunks.push(chunk);callback();}});res.setHeader=()=>{};
    await handler(request({...fixture,stream:true,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}),res);
    const data=Buffer.concat(chunks).toString().trim().split('\n\n').map(frame=>JSON.parse(frame.replace(/^data: /,'')));
    assert.equal(data[0].candidates[0].content.parts[0].thoughtSignature,'plain');assert.match(data[1].candidates[0].content.parts[0].thoughtSignature,/^st-vertex-paygo-tool:v1:/);assert.equal(signal.aborted,false);
    let aborted=false; const disconnect=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>{aborted=true;reject(new Error('aborted'));}))});
    const req=request({...fixture,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}), disconnected=response();const pending=disconnect(req,disconnected);await new Promise(resolve=>setImmediate(resolve));disconnected.emit('close');await pending;assert.equal(aborted,true);assert.equal(disconnected.data,undefined);
});
test('default local HTTP transport parses JSON and never follows redirects', async () => {
    const http=require('node:http');const {requestLoopback}=require('../src/native-gemini.cjs');
    const server=http.createServer((req,res)=>{ if(req.url==='/redirect'){res.writeHead(302,{Location:'http://example.invalid'});res.end();}else {res.setHeader('Content-Type','application/json');res.end('{"ok":true}');} });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {const base=`http://127.0.0.1:${server.address().port}`;const result=await requestLoopback(new URL(base),{method:'POST',body:'{}'});assert.deepEqual(await result.json(),{ok:true});const redirect=await requestLoopback(new URL(base+'/redirect'),{method:'POST',body:'{}'});assert.equal(redirect.status,302);assert.equal(redirect.ok,false);await redirect.body.cancel();}finally {await new Promise(resolve=>server.close(resolve));}
});
function loadHostFixture(t) {
    const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
    const filename=path.resolve(__dirname,'../../SillyTavern-1.18.0/src/prompt-converters.js');
    if(!fs.existsSync(filename)){t.skip('Optional host source fixture unavailable');return null;}
    const source=fs.readFileSync(filename,'utf8');const extract=name=>{const start=source.indexOf('export function '+name+'(');return source.slice(start,source.indexOf('\n/**',start)).replace('export function','function');};
    const context={crypto:require('node:crypto'),enableThoughtSignatures:true,GEMINI_MEDIA_RESOLUTION:{},tryParse:JSON.parse,PROMPT_PLACEHOLDER:'placeholder',PROMPT_PROCESSING_TYPE:{MERGE:'merge',MERGE_TOOLS:'merge_tools',SEMI:'semi',SEMI_TOOLS:'semi_tools',STRICT:'strict',STRICT_TOOLS:'strict_tools',SINGLE:'single',CLAUDE:'claude'}};
    return vm.runInNewContext(extract('mergeMessages')+'\n'+extract('postProcessPrompt')+'\n'+extract('convertGooglePrompt')+'\n({convertGooglePrompt,postProcessPrompt,GEMINI_SAFETY:[],VERTEX_SAFETY:[]})',context);
}
test('text metadata restores every part signature and rejects edits or different roles',async t=>{
    const helpers=loadHostFixture(t);if(!helpers)return;const actual={async getNativeGeminiHelpers(){return helpers;}};
    const {packTextSignature}=require('../src/native-gemini.cjs');const signature=packTextSignature([{text:'first',thoughtSignature:'one'},{text:'second',thoughtSignature:'two'}]);
    const body=await buildNativeGeminiBody({...fixture,messages:[{role:'assistant',content:'firstsecond',signature},{role:'user',content:'next'}]},actual);
    assert.deepEqual(JSON.parse(JSON.stringify(body.contents[0].parts)),[{text:'first',thoughtSignature:'one'},{text:'second',thoughtSignature:'two'}]);
    for (const message of [{role:'assistant',content:'firstsecond edited',signature},{role:'user',content:'firstsecond',signature}]) {
        const changed=await buildNativeGeminiBody({...fixture,messages:[message,{role:'user',content:'next'}]},actual);assert.equal(changed.contents[0].parts.some(part=>part.thoughtSignature),false);
    }
});
test('actual custom prompt postprocessing runs before Google conversion',async t=>{
    const helpers=loadHostFixture(t);if(!helpers)return;
    const actual={async getNativeGeminiHelpers(){return helpers;}};
    const body=await buildNativeGeminiBody({...fixture,custom_prompt_post_processing:'single',user_name:'User',char_name:'Char',messages:[{role:'user',content:'question'},{role:'assistant',content:'answer',signature:'signature'}]},actual);
    assert.equal(body.contents.length,1);assert.equal(body.contents[0].role,'user');
    assert.match(body.contents[0].parts.map(part=>part.text??'').join(''),/User: question\n\nChar: answer/);assert.equal(body.contents[0].parts.some(part=>part.thoughtSignature),false);
});
test('stream final metadata retains all nonthought text parts and nonstream exposes explicit signature',async()=>{
    const {Writable}=require('node:stream');const {unpackTextSignature}=require('../src/native-gemini.cjs');
    const frames=[{candidates:[{content:{parts:[{thought:true,text:'reason',thoughtSignature:'reasonSig'},{text:'one',thoughtSignature:'sig1'}]}}]},{candidates:[{content:{parts:[{text:'two',thoughtSignature:'sig2'}]}}]},{candidates:[{finishReason:'STOP'}]}];
    const chunks=[];const res=new Writable({write(chunk,_enc,cb){chunks.push(chunk);cb();}});res.setHeader=()=>{};
    const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:true,body:new ReadableStream({start(c){c.enqueue(Buffer.from(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')));c.close();}})})});
    await handler(request({...fixture,stream:true,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}),res);
    const parsed=Buffer.concat(chunks).toString().trim().split('\n\n').map(frame=>JSON.parse(frame.replace(/^data: /,'')));
    const metadata=unpackTextSignature(parsed.at(-1).candidates[0].content.parts.at(-1).thoughtSignature);
    assert.deepEqual(metadata,{parts:[{text:'one',thoughtSignature:'sig1'},{text:'two',thoughtSignature:'sig2'}],text:'onetwo'});
    const output=response();const plain=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:structuredClone(metadata.parts)}}]})})});
    await plain(request({...fixture,reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'}),output);
    assert.deepEqual(unpackTextSignature(output.data.nativeGeminiSignature),metadata);assert.equal(output.data.responseContent.parts.at(-1).thoughtSignature,output.data.nativeGeminiSignature);
});
test('local HTTP nonstream reader handles delayed chunks without web-stream preconsumption',async()=>{
    const http=require('node:http');const {requestLoopback}=require('../src/native-gemini.cjs');
    const server=http.createServer((_req,res)=>{res.write('{"text":"');setTimeout(()=>{res.write('first');setTimeout(()=>res.end('second"}'),15);},15);});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {const result=await requestLoopback(new URL(`http://127.0.0.1:${server.address().port}`),{method:'POST',body:'{}'});await new Promise(resolve=>setTimeout(resolve,60));assert.deepEqual(await result.json(),{text:'firstsecond'});}finally {await new Promise(resolve=>server.close(resolve));}
});

const target={reverse_proxy:'http://127.0.0.1:1234/proxy/ticket',proxy_password:'private'};
function sseHandler(frames,{fail}={}) {
    return createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:true,body:new ReadableStream({start(c){c.enqueue(Buffer.from(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')));if(fail)setTimeout(()=>c.error(fail),5);else c.close();}})})});
}
async function runStream(handler) {
    const {Writable}=require('node:stream');const chunks=[];const res=new Writable({write(chunk,_enc,cb){chunks.push(chunk);cb();}});res.setHeader=()=>{};
    await handler(request({...fixture,stream:true,...target}),res);
    assert.equal(res.writableEnded,true);
    return Buffer.concat(chunks).toString().trim().split('\n\n').map(frame=>JSON.parse(frame.replace(/^data: /,'')));
}
test('loopback failures keep the plugin code, message and details in a host-readable error', async () => {
    const failure={error:true,code:'GEMINI4_UPSTREAM_HTTP_ERROR',message:'The Google upstream returned HTTP 401: Token expired',details:{upstreamStatus:401,upstreamMessage:'Token expired'}};
    const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:false,status:401,json:async()=>failure})});
    const res=response();await handler(request({...fixture,...target}),res);
    assert.equal(res.statusCode,400);
    assert.deepEqual(res.data,{error:{code:failure.code,message:failure.message,details:failure.details},code:failure.code,message:failure.message});
});
test('stream without reply text reports an exhausted output budget once', async () => {
    const frames=await runStream(sseHandler([{candidates:[{content:{parts:[{thought:true,text:'thinking'},{text:''}]}}]},{candidates:[{finishReason:'MAX_TOKENS',content:{parts:[]}}]}]));
    assert.equal(frames.filter(frame=>frame.error).length,1);
    assert.equal(frames.at(-1).error.code,'GEMINI4_OUTPUT_BUDGET_EXHAUSTED');assert.deepEqual(frames.at(-1).error.details,{reason:'MAX_TOKENS'});
    const truncated=await runStream(sseHandler([{candidates:[{content:{parts:[{text:'partial'}]}}]},{candidates:[{finishReason:'MAX_TOKENS'}]}]));
    assert.equal(truncated.some(frame=>frame.error),false);
    // Blocked before any visible or thought frame returns HTTP 502 JSON, not HTTP 200 SSE.
    const blockedHeaders={};
    const blockedRes=Object.assign(response(),{setHeader(name,value){blockedHeaders[name]=value;}});
    await sseHandler([{promptFeedback:{blockReason:'PROHIBITED_CONTENT'}}])(request({...fixture,stream:true,...target}),blockedRes);
    assert.equal(blockedRes.statusCode,502);
    assert.equal(blockedHeaders['Content-Type'],undefined);
    assert.equal(blockedRes.data.error.code,'NATIVE_GEMINI_EMPTY_RESPONSE');
    assert.match(blockedRes.data.error.message,/PROHIBITED_CONTENT/);
});
test('stream keeps an upstream error event and ends a broken stream with an error event', async () => {
    const forwarded=await runStream(sseHandler([{candidates:[{content:{parts:[{thought:true,text:'thinking'}]}}]},{error:{code:'GEMINI4_UPSTREAM_HTTP_ERROR',message:'quota'}}]));
    assert.deepEqual(forwarded.filter(frame=>frame.error).map(frame=>frame.error.message),['quota']);
    const broken=await runStream(sseHandler([{candidates:[{content:{parts:[{text:'partial'}]}}]}],{fail:new Error('socket reset')}));
    assert.equal(broken[0].candidates[0].content.parts[0].text,'partial');assert.equal(broken.at(-1).error.code,'NATIVE_GEMINI_FAILED');
});
test('nonstream thought-only MAX_TOKENS fails with the output budget code', async () => {
    const handler=createNativeGeminiHandler({runtime,loopbackTransport:{baseUrl:'http://127.0.0.1:1234'},fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{thought:true,text:'think'}]}}]})})});
    const res=response();await handler(request({...fixture,...target}),res);
    assert.equal(res.statusCode,502);assert.equal(res.data.error.code,'GEMINI4_OUTPUT_BUDGET_EXHAUSTED');assert.equal(res.data.error.message,res.data.message);
});
test('native body accepts every supported Gemini 4 model and rejects others', async () => {
    for (const model of ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-argon-cyber-permissive']) {
        const body = await buildNativeGeminiBody({...fixture, model, chat_completion_source:'vertexai', reasoning_effort:'max'}, runtime);
        assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, model === 'gemini-4-hydrogen' ? 'XHIGH' : 'HIGH');
    }
    for (const model of ['gemini-3.1-pro-preview', 'gemini-4-carbon-preview', 'gemini-4-neon-preview']) {
        await assert.rejects(buildNativeGeminiBody({...fixture, model}, runtime), error => error.code === 'NATIVE_GEMINI_MODEL_UNSUPPORTED');
    }
});
test('Hydrogen maps the top effort to XHIGH and keeps the model default on auto', async () => {
    const level = async (model, reasoning_effort) => (await buildNativeGeminiBody({...fixture, model, reasoning_effort}, runtime)).generationConfig.thinkingConfig.thinkingLevel;
    for (const [effort, expected] of [['min', 'LOW'], ['low', 'LOW'], ['medium', 'MEDIUM'], ['high', 'HIGH'], ['max', 'XHIGH'], ['auto', undefined]]) {
        assert.equal(await level('gemini-4-hydrogen', effort), expected);
    }
    assert.equal(await level('gemini-4-carbon', 'max'), 'HIGH');
});
test('Neon keeps the top effort at HIGH until Google documents XHIGH for it', async () => {
    const level = async reasoning_effort => (await buildNativeGeminiBody({...fixture, model:'gemini-4-neon', reasoning_effort}, runtime)).generationConfig.thinkingConfig.thinkingLevel;
    for (const [effort, expected] of [['min', 'LOW'], ['medium', 'MEDIUM'], ['high', 'HIGH'], ['max', 'HIGH'], ['auto', undefined]]) {
        assert.equal(await level(effort), expected);
    }
});
test('only Vertex Hydrogen and Neon ask Google to drop signatures bound to edited context', async () => {
    const config = async (model, chat_completion_source) => (await buildNativeGeminiBody({...fixture, model, chat_completion_source, reasoning_effort:'high', include_reasoning:true}, runtime)).generationConfig.thinkingConfig;
    for (const model of ['gemini-4-hydrogen', 'gemini-4-neon']) {
        assert.deepEqual(await config(model, 'vertexai'), {includeThoughts:true, thinkingLevel:'HIGH', prefixMismatchBehavior:'DROP'});
        // AI Studio's ThinkingConfig has no prefix mismatch field.
        assert.deepEqual(await config(model, 'makersuite'), {includeThoughts:true, thinkingLevel:'HIGH'});
    }
    for (const model of ['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-argon-cyber-permissive']) {
        assert.equal((await config(model, 'vertexai')).prefixMismatchBehavior, undefined);
    }
});

test('reasoning_effort off and none map to LOW and tool.function.strict is stripped', async () => {
    for (const effort of ['off', 'OFF', 'none', 'None']) {
        const body = await buildNativeGeminiBody({ ...fixture, reasoning_effort: effort }, runtime);
        assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
    }
    const inputTools = [{
        type: 'function',
        function: {
            name: 'lookup',
            description: 'Lookup item',
            strict: true,
            parameters: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { q: { type: 'string' } } },
        },
    }];
    const body = await buildNativeGeminiBody({ ...fixture, tools: inputTools }, runtime);
    assert.equal(Object.hasOwn(body.tools[0].function_declarations[0], 'strict'), false);
    assert.equal(Object.hasOwn(body.tools[0].function_declarations[0].parameters, '$schema'), false);
    assert.equal(inputTools[0].function.strict, true);
});

test('nonstream returns compatibility finish_reason, index, and normalized top-level usage', async () => {
    const cases = [
        {
            data: {
                candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'hello' }] } }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 3, totalTokenCount: 17 },
            },
            finishReason: 'stop',
            usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 },
        },
        {
            data: {
                candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ text: 'cut' }] } }],
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 3 },
            },
            finishReason: 'length',
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        },
        {
            data: {
                candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [{ text: 'partial' }] } }],
            },
            finishReason: 'content_filter',
            usage: undefined,
        },
        {
            data: {
                candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'fn-1', name: 'tool', args: {} } }] } }],
                usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            },
            finishReason: 'tool_calls',
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        },
        {
            data: {
                candidates: [{ content: { role: 'model', parts: [{ text: 'no reason' }] } }],
            },
            finishReason: null,
            usage: undefined,
        },
    ];
    for (const item of cases) {
        const handler = createNativeGeminiHandler({
            runtime,
            loopbackTransport: { baseUrl: 'http://127.0.0.1:1234' },
            fetchImpl: async () => ({ ok: true, json: async () => structuredClone(item.data) }),
        });
        const res = response();
        await handler(request({ ...fixture, ...target }), res);
        assert.equal(res.statusCode, undefined);
        assert.equal(res.data.choices[0].index, 0);
        assert.equal(res.data.choices[0].finish_reason, item.finishReason);
        assert.deepEqual(res.data.usage, item.usage);
        assert.ok(Array.isArray(res.data.candidates));
        assert.ok(res.data.responseContent);
    }
});

test('pre-header streaming errors return HTTP 502 JSON without committing SSE headers', async () => {
    const runPreHeaderError = async handler => {
        const headers = {};
        const res = Object.assign(response(), { setHeader(name, value) { headers[name] = value; } });
        await handler(request({ ...fixture, stream: true, ...target }), res);
        assert.equal(headers['Content-Type'], undefined);
        assert.equal(res.statusCode, 502);
        return res.data;
    };

    // 1. Upstream error on the very first SSE frame.
    const firstError = await runPreHeaderError(sseHandler([{ error: { code: 'GEMINI4_UPSTREAM_HTTP_ERROR', message: 'quota exceeded' } }]));
    assert.equal(firstError.error.code, 'GEMINI4_UPSTREAM_HTTP_ERROR');
    assert.equal(firstError.error.message, 'quota exceeded');

    // 2. Output budget exhausted with zero streamable frames.
    const emptyBudget = await runPreHeaderError(sseHandler([{ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }]));
    assert.equal(emptyBudget.error.code, 'GEMINI4_OUTPUT_BUDGET_EXHAUSTED');

    // 3. Stream breaks before emitting any frame.
    const earlyBreak = await runPreHeaderError(sseHandler([], { fail: new Error('socket reset') }));
    assert.equal(earlyBreak.error.code, 'NATIVE_GEMINI_FAILED');
});

test('trailing assistant message is rejected unless continuation or single post-processing is active', async () => {
    const { PluginError } = require('../src/errors.cjs');
    const prefillMessages = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Prefill' }];

    // Non-continue trailing assistant throws 400 GEMINI4_PREFILL_UNSUPPORTED.
    await assert.rejects(
        buildNativeGeminiBody({ ...fixture, messages: prefillMessages }, runtime),
        error => error instanceof PluginError
            && error.status === 400
            && error.code === 'GEMINI4_PREFILL_UNSUPPORTED'
            && /assistant prefill/i.test(error.message),
    );

    // Handler returns HTTP 400 JSON before touching upstream (including stream: true).
    let fetched = false;
    const handler = createNativeGeminiHandler({
        runtime,
        loopbackTransport: { baseUrl: 'http://127.0.0.1:1234' },
        fetchImpl: () => { fetched = true; },
    });
    const headers = {};
    const res = Object.assign(response(), { setHeader(name, value) { headers[name] = value; } });
    await handler(request({ ...fixture, stream: true, messages: prefillMessages, ...target }), res);
    assert.equal(fetched, false);
    assert.equal(headers['Content-Type'], undefined);
    assert.equal(res.statusCode, 400);
    assert.equal(res.data.error.code, 'GEMINI4_PREFILL_UNSUPPORTED');

    // Explicit type: 'continue' appends the continuation user prompt.
    const expectedPrompt = 'Continue the previous assistant response from where it stopped, without repeating previous content.';
    const byType = await buildNativeGeminiBody({ ...fixture, type: 'continue', messages: prefillMessages }, runtime);
    assert.equal(byType.contents.length, 3);
    assert.deepEqual(byType.contents[2], { role: 'user', parts: [{ text: expectedPrompt }] });

    // Explicit continue_prefill: true appends the continuation user prompt when ending with model.
    const byFlag = await buildNativeGeminiBody({ ...fixture, continue_prefill: true, messages: prefillMessages }, runtime);
    assert.equal(byFlag.contents.length, 3);
    assert.deepEqual(byFlag.contents[2], { role: 'user', parts: [{ text: expectedPrompt }] });

    // continue_prefill: true does not append an extra user turn if prompt already ends with user.
    const userEnding = await buildNativeGeminiBody({ ...fixture, continue_prefill: true, messages: [{ role: 'user', content: 'Hello' }] }, runtime);
    assert.equal(userEnding.contents.length, 1);

    // custom_prompt_post_processing: 'single' converts trailing assistant into a user message before the check.
    const singleRuntime = {
        async getNativeGeminiHelpers() {
            const base = await runtime.getNativeGeminiHelpers();
            return {
                ...base,
                postProcessPrompt(messages, mode) {
                    assert.equal(mode, 'single');
                    return [{ role: 'user', content: messages.map(m => `${m.role}: ${m.content}`).join('\n\n') }];
                },
            };
        },
    };
    const singleBody = await buildNativeGeminiBody({ ...fixture, custom_prompt_post_processing: 'single', messages: prefillMessages }, singleRuntime);
    assert.equal(singleBody.contents.length, 1);
    assert.equal(singleBody.contents[0].role, 'user');
    assert.match(singleBody.contents[0].parts[0].text, /assistant: Prefill/);
});

test('reasoning_effort off/none/min/minimal suppress includeThoughts while other efforts preserve it', async () => {
    for (const effort of ['off', 'OFF', 'none', 'None', 'min', 'MIN', 'minimal', 'Minimal']) {
        const body = await buildNativeGeminiBody({ ...fixture, reasoning_effort: effort, include_reasoning: true }, runtime);
        assert.deepEqual(body.generationConfig.thinkingConfig, { includeThoughts: false, thinkingLevel: 'LOW' });
    }
    const preserved = [
        ['auto', undefined],
        ['low', 'LOW'],
        ['medium', 'MEDIUM'],
        ['high', 'HIGH'],
        ['max', 'HIGH'],
    ];
    for (const [effort, expectedLevel] of preserved) {
        const enabled = await buildNativeGeminiBody({ ...fixture, reasoning_effort: effort, include_reasoning: true }, runtime);
        const disabled = await buildNativeGeminiBody({ ...fixture, reasoning_effort: effort, include_reasoning: false }, runtime);
        const expectedEnabled = expectedLevel ? { includeThoughts: true, thinkingLevel: expectedLevel } : { includeThoughts: true };
        const expectedDisabled = expectedLevel ? { includeThoughts: false, thinkingLevel: expectedLevel } : { includeThoughts: false };
        assert.deepEqual(enabled.generationConfig.thinkingConfig, expectedEnabled);
        assert.deepEqual(disabled.generationConfig.thinkingConfig, expectedDisabled);
    }
});
