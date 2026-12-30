"""Read-only release inventory. Supply the approved inventory on stdin. Never dump environment."""
import json
import re
import subprocess
import sys
from collections import Counter

# Only non-sensitive build facts leave the process. Do not read account rows.
FINGERPRINT = r"""
const fs=require('node:fs'),crypto=require('node:crypto');
const digest=files=>{
 const hash=crypto.createHash('sha256');
 for(const f of files.sort()) {
   hash.update(f+'\0').update(crypto.createHash('sha256').update(fs.readFileSync(f)).digest());
 }
 return hash.digest('hex');
};
const source=fs.readdirSync('src',{recursive:true}).filter(f=>f.endsWith('.js')).map(f=>'src/'+f);
const guards=['middlewares/auth','middlewares/authMiddleware','utils/sessionRevision',
  'routes/oauthRoutes','routes/ssoRoutes','routes/developerSsoLiveRoutes','services/emailOtpLogin',
  'controllers/web3AuthController'].map(f=>'src/'+f+'.js');
const client=require('@prisma/client').Prisma.UserScalarFieldEnum;
console.log(JSON.stringify({
 source:digest(source),schema:digest(['prisma/schema.prisma']),guards:digest(guards),
 shared:process.env.DDC_SHARED_AUTH_STATE==='true',
 revision:Boolean(client.sessionRevision && client.identityChangedAt)
}));
"""
CONNECTIONS = """
const db=new(require('@prisma/client').PrismaClient)();
db.$queryRawUnsafe("SELECT host(client_addr) AS ip, count(*)::int AS n, count(*) filter(where state='idle')::int AS idle, current_setting('max_connections')::int AS capacity, current_setting('superuser_reserved_connections')::int + coalesce(current_setting('reserved_connections', true)::int,0) AS reserved FROM pg_stat_activity WHERE backend_type='client backend' OR backend_type IS NULL GROUP BY client_addr")
.then(rows=>console.log(JSON.stringify(rows))).catch(()=>process.exitCode=1).finally(()=>db.$disconnect());
"""

def run(*args):
    return subprocess.check_output(args, text=True, timeout=18, stderr=subprocess.DEVNULL).strip()

def inspect(name):
    if not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_.-]*', name):
        raise ValueError('Invalid name')
    fmt = '{{.Id}} {{.Image}} {{.State.Running}} {{.RestartCount}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}'
    cid, image, running, restarts, *ips = run('docker','inspect','--format',fmt,name).split()
    if running!='true' or not ips:
        raise ValueError('Expected running service')
    return cid,image,int(restarts),ips

def summarize(rows, owners):
    counts=Counter()
    for r in rows:
        group=owners.get(r['ip'],'other')
        counts[group]+=r['n']
        counts[group+'_idle']+=r['idle']
    return dict(counts,total=sum(r['n'] for r in rows),capacity=rows[0]['capacity'],reserved=rows[0].get('reserved',0))

def audit(config):
    roles=config['roles']
    if not roles or len(set(roles.values()))!=len(roles):
        raise ValueError('Duplicate or empty service mapping')
    facts={}
    owners={}
    def track(ips,group):
        for ip in ips:
            if ip in owners:
                raise ValueError('Ambiguous network mapping')
            owners[ip]=group
    for role,name in roles.items():
        cid,image,restarts,ips=inspect(name)
        track(ips,'serving')
        attrs=json.loads(run('docker','exec',cid,'node','-e',FINGERPRINT))
        if inspect(name)[0]!=cid:
            raise ValueError('Container changed during inspection')
        facts[role]=dict(attrs,image=image,restarts=restarts)
    for name in config.get('standby',[]):
        track(inspect(name)[3],'standby')
    rows=json.loads(run('docker','exec',roles['api'],'node','-e',CONNECTIONS))
    return dict(services=facts,connections=summarize(rows,owners))

def issues(facts, config):
    services=facts['services']
    expected=config.get('expected',{})
    errors=[]
    slots=facts.get('connections')
    if slots:
        free=slots['capacity']-slots['reserved']-slots['total']
        # Allow one warm replacement API (19 observed), plus the monitor.
        if free < 20:
            errors.append('insufficient database slots for rolling replacement')
    if set(services)!=set(expected):
        errors.append('unapproved role set')
    for role,v in services.items():
        if not v['revision']:
            errors.append(role+' missing session fields')
        if v['restarts']:
            errors.append(role+' restarted')
        for key in ('source','schema','guards','shared','image'):
            if v[key]!=expected.get(role,{}).get(key):
                errors.append(role+' '+key+' mismatch')
    return errors

if __name__=='__main__':
    try:
        config=json.load(sys.stdin)
        facts=audit(config)
        result=issues(facts,config)
        print(json.dumps(dict(**facts,issues=result),sort_keys=True))
        sys.exit(1 if result else 0)
    except Exception as exc:
        sys.exit('Release inventory unavailable: '+type(exc).__name__)
