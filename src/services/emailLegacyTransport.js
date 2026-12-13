'use strict';
const {isIP}=require('node:net');
const http=require('node:http');

// The deployment pins a private origin. No incoming URL, forwarded chain,
// client redirect, proxy settings or request headers can choose a destination.
function transport({host,port,purpose,operation}) {
  if(isIP(host)!==4 || !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
      !Number.isInteger(port)||port<1||port>65535||
      !['bind','login'].includes(purpose)||!['send','verify'].includes(operation)) throw Error('Invalid legacy target');
  const path='/api/auth/email-'+(purpose==='bind'?'bind':'code')+'/'+operation;
  return (req,res)=>new Promise((resolve,reject)=>{
    if(!isIP(req.ip)) return reject(Error('Missing client address'));
    const headers={'Content-Type':'application/json','X-Forwarded-For':req.ip};
    if(purpose==='bind'){
      if(!req.user?.id||!req.headers.authorization) return reject(Error('Missing binding identity'));
      headers.Authorization=req.headers.authorization;
    }
    const raw=Buffer.from(JSON.stringify(req.body??{}));
    headers['Content-Length']=raw.length;
    const upstream=http.request({host,port,path,method:'POST',headers,agent:false,
      signal:AbortSignal.timeout(120000)},incoming=>{
      const {statusCode:status}=incoming;
      if((status<200||status>=300&&status<400)||!/^application\/json\b/i.test(incoming.headers['content-type']||'')){
        incoming.resume();return reject(Error('Unexpected legacy response'));
      }
      const chunks=[];let size=0;
      incoming.on('error',reject);
      incoming.on('data',chunk=>{
        size+=chunk.length;
        if(size>1048576) return incoming.destroy(Error('Oversized response'));
        chunks.push(chunk);
      });
      incoming.once('end',()=>{
        if(!incoming.complete) return reject(Error('Partial legacy response'));
        try{
          const data=JSON.parse(Buffer.concat(chunks).toString());
          resolve({status,reply:()=>{
            const retry=incoming.headers['retry-after'];
            if(status===429&&/^\d+$/.test(retry))res.set('Retry-After',retry);
            res.set('Cache-Control','no-store');
            res.status(status).json(data);
          }});
        }catch{reject(Error('Invalid legacy response'))}
      });
    });
    upstream.once('error',reject);
    upstream.end(raw);
  });
}
module.exports={transport};
