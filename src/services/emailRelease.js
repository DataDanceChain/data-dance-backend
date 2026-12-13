'use strict';
const {realpathSync,lstatSync,openSync, closeSync, fstatSync, readFileSync, constants}=require('node:fs');
const {emailHandoff}=require('./emailHandoff');
const {transport}=require('./emailLegacyTransport');

// Root-managed read-only mount, atomically replaced by the ingress coordinator.
// No client headers select a release or turn on admission.
function releaseBridge({directory,generation,host,port}) {
  if (!/^[0-9a-f]{64}$/.test(generation)) throw Error('Missing legacy generation');
  const root=lstatSync(directory);
  if(realpathSync(directory)!==directory||!root.isDirectory()||root.uid!==0||(root.mode&0o022))throw Error('Invalid evidence directory');
  const {withState}=require('../utils/authWindowStore');
  return (purpose,operation)=>emailHandoff({
    purpose,operation,legacy:transport({host,port,purpose,operation}),
    readEpoch(){
      const fd=openSync(directory+'/email-owner.json',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const s=fstatSync(fd);
        if(!s.isFile()||s.size>4096||s.uid!==0||(s.mode&0o022))throw Error('Untrusted release evidence');
        const e=JSON.parse(readFileSync(fd,'utf8'));
        const now=Date.now();
        if(e.version!==1||!Number.isSafeInteger(e.start)||e.start<=0||
           (e.cut!==null&&(!Number.isSafeInteger(e.cut)||e.cut-e.start<3600000))||
           e.generation!==generation||e.exclusive!==true||!Number.isSafeInteger(e.observedAt)||
           e.observedAt>now||now-e.observedAt>5000||e.start>e.observedAt||
           (e.cut!==null&&(e.cut>e.observedAt||e.drained!==true)))throw Error('Missing live release proof');
        // A rollback or cold process must not send shared users back to legacy.
        return withState('email-owner-v1',generation,7*86400000,old=>{
          if(old&&(old.start!==e.start||(old.cut!==null&&old.cut!==e.cut)))
            throw Error('Inconsistent release history');
          if(Date.now()-e.observedAt>5000)throw Error('Release proof expired');
          return {state:{start:e.start,cut:e.cut},value:e};
        });
      }finally{closeSync(fd)}
    }
  });
}
function configuredBridge(env=process.env){
  if(env.DDC_EMAIL_HANDOFF_MODE===undefined)return ()=> (_req,_res,next)=>next();
  if(env.DDC_EMAIL_HANDOFF_MODE!=='bridge-v1'||env.DDC_SHARED_AUTH_STATE!=='true')throw Error('Unsupported handoff configuration');
  return releaseBridge({directory:'/run/ddc-mail-owner',generation:env.DDC_EMAIL_LEGACY_GENERATION,
    host:env.DDC_EMAIL_LEGACY_HOST,port:Number(env.DDC_EMAIL_LEGACY_PORT)});
}
module.exports={releaseBridge,configuredBridge};
