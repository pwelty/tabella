#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Project-owned macOS lifecycle. No brew services or global DB cluster used."""
import getpass, json, os, pathlib, plistlib, secrets, shutil, socket, subprocess, sys, time
OWNER = getpass.getuser()  # the cluster's owner role is named after the person running setup
ROOT=pathlib.Path(__file__).resolve().parent.parent
RUNTIME=ROOT/'.runtime'; DATA=RUNTIME/'pgdata'; PG=pathlib.Path('/opt/homebrew/opt/postgresql@17/bin')
UID=os.getuid(); DOMAIN=f'gui/{UID}'; APP='com.tabella.poc.web'; DB='com.tabella.poc.postgres'

def run(args, **kw): return subprocess.run([str(a) for a in args],check=True,**kw)
def read_env(): return dict(line.split('=',1) for line in (ROOT/'.env').read_text().splitlines() if line and not line.startswith('#'))
def write_plists():
    jobs=[(DB,[str(PG/'postgres'),'-D',str(DATA)]),(APP,[shutil.which('node') or '/opt/homebrew/bin/node','--env-file=.env','server.mjs'])]
    for label,args in jobs:
        doc={'Label':label,'ProgramArguments':args,'WorkingDirectory':str(ROOT),'RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':5,
             'StandardOutPath':str(RUNTIME/(label+'.log')),'StandardErrorPath':str(RUNTIME/(label+'.err.log')),
             'EnvironmentVariables':{'PATH':'/opt/homebrew/bin:/usr/bin:/bin','LC_ALL':'en_US.UTF-8'}}
        with (RUNTIME/(label+'.plist')).open('wb') as f: plistlib.dump(doc,f)
def up(label):
    if subprocess.run(['launchctl','print',f'{DOMAIN}/{label}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode:
        run(['launchctl','bootstrap',DOMAIN,RUNTIME/(label+'.plist')])
def down(label):
    subprocess.run(['launchctl','bootout',f'{DOMAIN}/{label}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(120):
        gone=subprocess.run(['launchctl','print',f'{DOMAIN}/{label}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode != 0
        if gone and (label != DB or not (DATA/'postmaster.pid').exists()): return
        time.sleep(.25)
    raise RuntimeError(f'{label} is still stopping. Inspect logs; do not delete a live postmaster.pid.')
def wait_db():
    for _ in range(40):
        if not subprocess.run([str(PG/'pg_isready'),'-h','127.0.0.1','-p','55438'],stdout=subprocess.DEVNULL).returncode:return
        time.sleep(.5)
    raise RuntimeError('PG did not become ready; inspect .runtime logs')
def sql(statement):
    env=read_env(); run([PG/'psql',env['ADMIN_DATABASE_URL'],'-v','ON_ERROR_STOP=1','-c',statement],stdout=sys.stdout)
def setup():
    RUNTIME.mkdir(exist_ok=True,mode=0o700)
    if not DATA.exists():
        for port in (4318,55438):
            with socket.socket() as s:s.bind(('127.0.0.1',port))
        if (ROOT/'.env').exists(): raise RuntimeError('Existing .env without cluster; inspect before setup')
        password=secrets.token_hex(24);app_password=secrets.token_hex(24)
        pwfile=RUNTIME/'init-password';pwfile.write_text(password);pwfile.chmod(0o600)
        try:run([PG/'initdb','-D',DATA,'-U',OWNER,'--auth-local=scram-sha-256','--auth-host=scram-sha-256','--pwfile',pwfile,'--encoding=UTF8','--locale=en_US.UTF-8'])
        finally:pwfile.unlink(missing_ok=True)
        with (DATA/'postgresql.conf').open('a') as f:f.write("\n# Tabella isolated POC\nlisten_addresses = '127.0.0.1'\nport = 55438\nunix_socket_directories = ''\nmax_connections = 100\nshared_buffers = '32MB'\n")
        (ROOT/'.env').write_text(f'PORT=4318\nDATABASE_URL=postgresql://tabella_app:{app_password}@127.0.0.1:55438/tabella_poc\nADMIN_DATABASE_URL=postgresql://{OWNER}:{password}@127.0.0.1:55438/postgres\n')
        (ROOT/'.env').chmod(0o600)
        write_plists();up(DB);wait_db()
        sql("CREATE DATABASE tabella_poc")
        sql(f"CREATE ROLE tabella_app LOGIN PASSWORD '{app_password}'")
        env=read_env();env['ADMIN_DATABASE_URL']=env['ADMIN_DATABASE_URL'].rsplit('/',1)[0]+'/tabella_poc'
        (ROOT/'.env').write_text(''.join(f'{k}={v}\n' for k,v in env.items()));(ROOT/'.env').chmod(0o600)
        run([shutil.which('node'),'--env-file=.env','scripts/seed.mjs'],cwd=ROOT)
        sql('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO tabella_app; GRANT SELECT ON artists,artworks TO tabella_app; GRANT INSERT,UPDATE ON artworks TO tabella_app; GRANT USAGE,SELECT ON SEQUENCE artworks_id_seq TO tabella_app;')
    else: write_plists();up(DB);wait_db()
    up(APP)

if __name__=='__main__':
    command=sys.argv[1] if len(sys.argv)>1 else 'status'
    if command=='setup':setup()
    elif command=='start':write_plists();up(DB);wait_db();up(APP)
    elif command=='stop':down(APP);down(DB)
    elif command=='restart':down(APP);down(DB);write_plists();up(DB);wait_db();up(APP)
    elif command=='status':
        for label in [DB,APP]:
            result=subprocess.run(['launchctl','print',f'{DOMAIN}/{label}'],capture_output=True,text=True)
            print(label+': '+('loaded' if result.returncode==0 else 'stopped'))
            if result.returncode==0:
                print('\n'.join(line.strip() for line in result.stdout.splitlines() if line.strip().startswith(('state =','pid =','last exit code ='))))
        result=subprocess.run([str(PG/'pg_isready'),'-h','127.0.0.1','-p','55438'])
        sys.exit(result.returncode)
    else:raise SystemExit('Use setup | start | stop | restart | status')
