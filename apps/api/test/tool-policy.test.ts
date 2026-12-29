import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeCommand } from '../src/agents/command-parse.js';
import { classifyAws, decideTool, gitCommand, isClaudeCodeFile, type PolicyContext } from '../src/agents/tool-policy.js';

/**
 * The shell side of the tool policy: high-risk commands (databases, migrations, deploys,
 * IAM and secret changes) always wait for approval, read-only AWS calls run freely outside
 * production, and protected environments only run a small read-only allowlist unattended.
 */

const repo = path.resolve('/work/ws/repo');
const DEV: PolicyContext = { environmentKind: 'development', protected: false };
const STAGING: PolicyContext = { environmentKind: 'staging', protected: false };
const PROD: PolicyContext = { environmentKind: 'production', protected: true };

const bash = (command: string, ctx: PolicyContext = DEV) => decideTool(repo, 'Bash', { command }, undefined, ctx);
const action = (command: string, ctx: PolicyContext = DEV) => bash(command, ctx).action;

function expectAll(commands: string[], expected: 'allow' | 'ask' | 'deny', ctx: PolicyContext = DEV) {
  for (const command of commands) expect(action(command, ctx), `${command} (${ctx.environmentKind})`).toBe(expected);
}

describe('command parsing', () => {
  const programs = (c: string) => analyzeCommand(c).commands.map((x) => x.argv[0]);

  it('splits on every command separator', () => {
    expect(programs('ls; psql && git status || echo x | grep y & wc -l\nnpm test')).toEqual(['ls', 'psql', 'git', 'echo', 'grep', 'wc', 'npm']);
    expect(programs('(cd a && make) |& tee log')).toEqual(['cd', 'make', 'tee']);
  });

  it('reads substitutions, shell -c strings and eval', () => {
    expect(programs('echo $(psql -c "select 1")')).toEqual(expect.arrayContaining(['echo', 'psql']));
    expect(programs('echo `mysql -e x`')).toEqual(expect.arrayContaining(['mysql']));
    expect(programs('echo "$(mongosh --eval 1)"')).toEqual(expect.arrayContaining(['mongosh']));
    expect(programs('bash -c "terraform apply -auto-approve"')).toEqual(['bash', 'terraform']);
    expect(programs("sh -lc 'cd infra; cdk deploy'")).toEqual(['sh', 'cd', 'cdk']);
    expect(programs('eval "kubectl apply -f x.yaml"')).toEqual(['eval', 'kubectl']);
    expect(programs('diff <(psql -c a) b')).toEqual(expect.arrayContaining(['psql', 'diff']));
  });

  it('strips paths, env prefixes and wrappers', () => {
    expect(analyzeCommand('PGPASSWORD=x /usr/bin/psql -h db').commands[0]).toMatchObject({ argv: ['psql', '-h', 'db'], envPrefix: true });
    expect(programs('env -i FOO=1 psql')).toEqual(['psql']);
    expect(programs('nohup timeout -s KILL 30 nice -n 5 terraform apply')).toEqual(['terraform']);
    expect(programs('xargs -I {} psql {}')).toEqual(['psql']);
    expect(programs('npx -y prisma@5 migrate deploy')).toEqual(['prisma']);
    expect(programs('bundle exec rails db:migrate')).toEqual(['rails']);
    expect(programs('python3 -m alembic upgrade head')).toEqual(['alembic']);
    // PowerShell: backslashes are path separators, the backtick escapes.
    expect(analyzeCommand('C:\\tools\\PSQL.EXE -c x', { dialect: 'powershell' }).commands[0]!.argv[0]).toBe('psql');
    expect(decideTool(repo, 'PowerShell', { command: 'C:\\tools\\PSQL.EXE -c x' }).action).toBe('ask');
    expect(analyzeCommand('p`sql', { dialect: 'powershell' }).commands[0]!.argv[0]).toBe('psql');
    expect(programs('find . -name "*.sql" -exec psql -f {} \\;')).toEqual(['find', 'psql']);
  });

  it('removes quotes and escapes the way the shell does', () => {
    expect(programs("ps''ql")).toEqual(['psql']);
    expect(programs('"psql" -c x')).toEqual(['psql']);
    expect(programs('p\\sql')).toEqual(['psql']);
    expect(programs('echo "a;b" \'c|d\'')).toEqual(['echo']);
  });

  it('flags programs computed at run time and file writes', () => {
    expect(analyzeCommand('$CMD -c x').dynamic).toBe(true);
    expect(analyzeCommand('x=psql; $x').dynamic).toBe(true);
    expect(analyzeCommand('$(which psql) -c x').dynamic).toBe(true);
    expect(analyzeCommand('/usr/bin/ps?l').dynamic).toBe(true);
    expect(analyzeCommand('echo "$HOME"').dynamic).toBe(false);
    expect(analyzeCommand('ls > out.txt').writes).toBe(true);
    expect(analyzeCommand('ls >> out.txt').writes).toBe(true);
    expect(analyzeCommand('ls &> out.txt').writes).toBe(true);
    expect(analyzeCommand('ls 2>/dev/null').writes).toBe(false);
    expect(analyzeCommand('ls 2>&1 | head').writes).toBe(false);
    expect(analyzeCommand('grep x < in.txt').writes).toBe(false);
  });
});

describe('high-risk commands ask in every environment', () => {
  const HIGH_RISK = [
    // database clients
    'psql -h db.internal -U app',
    'mysql -u root -e "DROP TABLE users"',
    'mongo mongodb://db/app',
    'mongosh "mongodb+srv://x"',
    'pg_dump app > dump.sql',
    'redis-cli FLUSHALL',
    // migrations
    'npx prisma migrate deploy',
    'prisma db push',
    'npx knex migrate:latest',
    'knex seed:run',
    'bin/rails db:migrate',
    'bundle exec rake db:drop',
    'alembic upgrade head',
    'python -m alembic downgrade -1',
    'flyway migrate',
    'liquibase update',
    'npx sequelize db:migrate',
    'npx sequelize-cli db:migrate:undo',
    'python manage.py migrate',
    'npx typeorm migration:run',
    'drizzle-kit push',
    'dotnet ef database update',
    // deploys
    'terraform apply -auto-approve',
    'terraform -chdir=infra destroy',
    'tofu apply',
    'cdk deploy --all',
    'npx cdk destroy MyStack',
    'serverless deploy --stage prod',
    'sls remove',
    'sam deploy --guided',
    'kubectl apply -f deploy.yaml',
    'kubectl -n prod delete pod x',
    'helm install app ./chart',
    'helm upgrade app ./chart',
    'helm uninstall app',
    'eb deploy production',
    'vercel deploy --prod',
    'vercel --prod',
    'vercel',
    'netlify deploy --prod',
    'pulumi up --yes',
    'firebase deploy',
    'fly deploy',
    'npm run deploy',
    'yarn db:reset',
    'pnpm run migrate',
    // IAM and secrets
    'aws iam create-user --user-name x',
    'aws iam attach-role-policy --role-name r --policy-arn arn',
    'aws iam put-user-policy --user-name x',
    'aws iam update-assume-role-policy --role-name r',
    'aws iam delete-role --role-name r',
    'aws iam detach-user-policy --user-name x',
    'aws secretsmanager put-secret-value --secret-id x',
    'aws secretsmanager delete-secret --secret-id x',
    'aws secretsmanager update-secret --secret-id x',
    'aws ssm put-parameter --name x --value y',
    'aws ssm delete-parameter --name x',
    'aws --profile prod --region us-east-1 iam create-access-key',
  ];

  it('in development, staging and production', () => {
    for (const ctx of [DEV, STAGING, PROD]) expectAll(HIGH_RISK, 'ask', ctx);
  });

  it('explains why in the approval reason', () => {
    expect(bash('psql -h db')).toEqual({ action: 'ask', reason: expect.stringMatching(/Database client/) });
    expect(bash('terraform apply')).toEqual({ action: 'ask', reason: expect.stringMatching(/Infrastructure change/) });
    expect(bash('aws iam create-user --user-name x')).toEqual({ action: 'ask', reason: expect.stringMatching(/IAM/) });
    expect(bash('npx prisma migrate deploy')).toEqual({ action: 'ask', reason: expect.stringMatching(/migration/i) });
    expect(bash('npm run deploy:prod')).toEqual({ action: 'ask', reason: expect.stringMatching(/package script "deploy:prod"/) });
  });

  it('cannot be slipped past by chaining, pipes, subshells or substitutions', () => {
    expectAll([
      'ls; psql -c "drop table x"',
      'ls && psql',
      'false || psql',
      'echo "select 1" | psql',
      'cat q.sql | mysql app',
      'ls & terraform apply',
      '(cd infra && terraform apply)',
      '{ terraform apply; }',
      'echo $(psql -c "select 1")',
      'echo `psql -c x`',
      'echo "$(kubectl delete ns prod)"',
      'diff <(psql -c a) b',
      'git status\npsql',
    ], 'ask');
  });

  it('cannot be slipped past with bash -c, eval or inline interpreters', () => {
    expectAll([
      'bash -c "psql -h db"',
      "sh -c 'terraform destroy -auto-approve'",
      'bash -lc "cdk deploy"',
      'zsh -c "helm upgrade x y"',
      'eval "psql"',
      'eval $CMD',
      'node -e "require(\'child_process\').execSync(\'psql -c 1\')"',
      'python3 -c "import os; os.system(\'mysql -e 1\')"',
    ], 'ask');
  });

  it('cannot be slipped past with env prefixes, wrappers or paths', () => {
    expectAll([
      'PGPASSWORD=secret psql -h db',
      'FOO=1 BAR=2 terraform apply',
      'env PGHOST=db psql',
      'env -- psql',
      '/usr/bin/psql -h db',
      '/usr/local/bin/terraform apply',
      './node_modules/.bin/prisma migrate deploy',
      'command psql',
      'exec psql',
      'nohup terraform apply &',
      'timeout 60 helm install x ./c',
      'xargs -n1 kubectl delete pod',
      'npx --yes knex migrate:latest',
      'pnpm exec prisma migrate reset',
      'pnpm dlx prisma db push',
      'npm exec -- sequelize db:migrate',
      'poetry run alembic upgrade head',
      'find . -name x -exec psql -f {} ;',
    ], 'ask');
  });

  it('cannot be slipped past with quoting, escapes, variables or globs', () => {
    expectAll([
      "ps''ql -h db",
      '"psql" -h db',
      'p\\sql -h db',
      "terra'form' apply",
      'x=psql; $x -h db',
      '$(which psql) -h db',
      '`echo psql` -h db',
      '/usr/bin/ps?l -h db',
      '/usr/bin/p[s]ql',
      "$'\\x70sql' -h db",
      '{psql,x}',
      'ps\\\nql -h db',
      '~/bin/psql',
      'exec -a innocent psql',
      'ls|psql',
      'ls&&psql',
      'psql<q.sql',
      'time psql',
    ], 'ask');
  });
});

describe('AWS CLI', () => {
  const READ_ONLY = [
    'aws ec2 describe-instances',
    'aws --region eu-west-1 ec2 describe-security-groups --output json',
    'aws s3api list-buckets',
    'aws lambda list-functions --max-items 5',
    'aws logs tail /aws/lambda/payments --follow',
    'aws logs filter-log-events --log-group-name g --filter-pattern ERROR',
    'aws logs get-log-events --log-group-name g --log-stream-name s',
    'aws sts get-caller-identity',
    'aws iam list-roles',
    'aws iam get-role --role-name r',
    'aws cloudformation describe-stacks | jq .Stacks[0].StackStatus',
  ];

  it('runs read-only calls without approval outside protected environments', () => {
    expectAll(READ_ONLY, 'allow', DEV);
    expectAll(READ_ONLY, 'allow', STAGING);
  });

  it('runs read-only calls in protected environments too (they are on the allowlist)', () => {
    expectAll(READ_ONLY, 'allow', PROD);
  });

  it('asks for anything else', () => {
    const others = [
      'aws s3 rm s3://x --recursive',
      'aws s3 cp file s3://bucket/',
      'aws s3 ls',
      'aws ec2 terminate-instances --instance-ids i-1',
      'aws lambda invoke --function-name x out.json',
      'aws configure list',
      'aws configure get aws_secret_access_key',
      'aws dynamodb delete-table --table-name t',
      'aws',
      'aws ec2',
    ];
    for (const ctx of [DEV, PROD]) expectAll(others, 'ask', ctx);
  });

  it('treats read calls that hand out secrets or credentials as not read-only', () => {
    expectAll([
      'aws secretsmanager get-secret-value --secret-id x',
      'aws ssm get-parameter --name x --with-decryption',
      'aws ssm get-parameters-by-path --path /app',
      'aws sts get-session-token',
      'aws ecr get-login-password',
      'aws ecr get-authorization-token',
      'aws ec2 get-password-data --instance-id i-1',
      'aws iam list-access-keys',
    ], 'ask');
  });

  it('does not let a read-only call carry a write along', () => {
    expectAll([
      'aws ec2 describe-instances; aws ec2 terminate-instances --instance-ids i-1',
      'aws ec2 describe-instances | xargs aws ec2 stop-instances --instance-ids',
      'aws sts get-caller-identity && bash -c "aws s3 rm s3://x"',
      'a=aws; $a s3 rm s3://x',
      'aws ec2 describe-instances --query "$(aws s3 rm s3://x)"',
    ], 'ask');
  });

  it('classifies calls', () => {
    expect(classifyAws(['aws', '--profile', 'p', 'ec2', 'describe-vpcs'])).toEqual({ read: true });
    expect(classifyAws(['aws', 'iam', 'create-role'])).toMatchObject({ read: false, highRisk: true });
    expect(classifyAws(['aws', 's3', 'sync', '.', 's3://b'])).toMatchObject({ read: false, highRisk: false });
  });
});

describe('protected environments', () => {
  it('run the read-only allowlist without approval', () => {
    expectAll([
      'ls -la',
      'cat README.md',
      'head -n 20 src/app.ts',
      'grep -rn "retry" src',
      'grep -r foo . 2>/dev/null',
      'rg TODO src',
      'find . -name "*.ts" -type f',
      'wc -l src/*.ts',
      'git status',
      'git diff HEAD~1 -- src',
      'git log --oneline -n 20',
      'git show HEAD:package.json',
      'git branch -a',
      'cat package.json | jq .scripts',
      'ls 2>&1 | head',
      'pwd && ls',
    ], 'allow', PROD);
  });

  it('ask for everything else', () => {
    const reason = bash('node scripts/fix.js', PROD);
    expect(reason).toEqual({ action: 'ask', reason: expect.stringMatching(/^Production environment: only read-only commands/) });
    expect(bash('node x.js', { environmentKind: 'staging', protected: true })).toEqual({ action: 'ask', reason: expect.stringMatching(/^Protected environment/) });
    expectAll([
      'node scripts/fix.js',
      'npm install',
      'npm run build',
      'touch a',
      'mkdir build',
      'cp a b',
      'mv a b',
      'sed -i s/a/b/ file',
      'awk "{print}" file',
      'ls > files.txt',
      'echo hi >> notes.md',
      'cat a | tee b',
      'ls; touch x',
      'echo $(whoami)',
      'GIT_PAGER=cat git log',
      'git -c core.pager=less log',
      'git diff --output=patch.diff',
      'git diff --ext-diff',
      'git commit -m x',
      'git checkout main',
      'git branch new-feature',
      'git stash',
      'rg --pre ./script.sh pattern',
      'find . -delete',
      'find . -exec cat {} ;',
      'sort -o out.txt in.txt',
      'npm test -- -u',
      'npx vitest',
      'bash -c "ls"',
      'make',
      'python script.py',
      'curl https://example.com',
      'cat <<EOF\nhello\nEOF',
    ], 'ask', PROD);
  });

  it('treat a production environment as protected even if it was unprotected', () => {
    expect(action('node x.js', { environmentKind: 'production', protected: false })).toBe('ask');
  });

  it('leave non-protected environments as before', () => {
    expectAll(['node scripts/fix.js', 'npm install', 'npm run build', 'touch a', 'ls > files.txt', 'echo $(date)', 'make'], 'allow', DEV);
  });
});

describe('git: the subcommand decides, wherever it is on the command line', () => {
  it('finds it behind the global options', () => {
    const sub = (c: string) => gitCommand(analyzeCommand(c).commands[0]!.argv)?.sub;
    expect(sub('git status')).toBe('status');
    expect(sub('git -C push status')).toBe('status'); // the value of an option is not the subcommand
    expect(sub('git --no-pager -C dir --git-dir=x --work-tree y log')).toBe('log');
    expect(sub('git -c color.ui=always --namespace n diff')).toBe('diff');
    expect(sub('git --version')).toBeUndefined();
    expect(sub('npm push')).toBeUndefined();
  });

  it('denies pushing and configuration', () => {
    expectAll([
      'git push', 'git -C . push origin main', 'git --no-pager push', 'git -c http.sslVerify=true push', 'git --git-dir=.git push', 'git --git-dir .git --work-tree . push',
      'cd src && git -C .. push', 'sh -c "git -C . push"', 'env A=1 git -P push', '/usr/bin/git -C . push', 'git send-pack origin', 'git subtree push --prefix x origin main',
      'git lfs push origin main', 'git -C . remote add x y', 'git -C . config user.name x', 'git --no-pager credential fill', 'git -c alias.up=push up',
    ], 'deny');
    expect(decideTool(repo, 'PowerShell', { command: 'git -C . push' }).action).toBe('deny');
    expect(decideTool(repo, 'Monitor', { command: 'git -C . push' }).action).toBe('deny');
  });

  it('asks before discarding work or when the subcommand is not known', () => {
    expectAll(['git -C . reset --hard', 'git --no-pager clean -fd', 'git $ACTION origin'], 'ask');
  });

  it('leaves other commands alone', () => {
    expectAll(['git -C . status', 'git --no-pager log --oneline -5', 'git -C push diff', 'git log --grep push', 'git -c color.ui=never show HEAD'], 'allow');
  });
});

describe('git written so that the shell decides the subcommand', () => {
  it('waits for the developer', () => {
    for (const command of [
      'git {push,origin} main', 'git -C {.,push} origin main', "D='. push'; git -C $D origin main", 'git pus? origin main',
      'git p[u]sh origin main', 'git $SUB origin main', 'git --git-dir=$G status', '{git,push} origin main',
    ]) {
      expect(decideTool(repo, 'Bash', { command }).action, command).not.toBe('allow');
    }
  });

  it('leaves special characters after the subcommand alone', () => {
    for (const command of ["git log --format='%h $x' -5", 'git show HEAD^{commit}', "git ls-files '*.ts'", 'git diff HEAD~1 -- src/[a-c].ts', 'git -C packages/api status']) {
      expect(decideTool(repo, 'Bash', { command }).action, command).toBe('allow');
    }
  });
});

describe('planning runs and files of Claude Code itself', () => {
  it('shell commands that could change something wait for the developer while planning', () => {
    const planning = (command: string, tool = 'Bash') => decideTool(repo, tool, { command }, undefined, { planning: true });
    for (const command of [
      'echo x > src/a.ts', 'touch a.ts', 'cp a.ts b.ts', 'sed -i s/a/b/ a.ts', "sed -n 'w out.txt' a.ts", "sed -n '1e touch x' a.ts",
      'tee a.ts < b.ts', 'node -e "1"', 'npm test', 'git stash', 'git checkout main', 'python3 fix.py', 'find . -name x -delete',
    ]) {
      expect(planning(command), command).toMatchObject({ action: 'ask' });
    }
    expect(planning('touch a.ts')).toMatchObject({ reason: expect.stringMatching(/^Planning:/) });
    expect(planning('touch a.ts', 'Monitor').action).toBe('ask');
    expect(planning('Set-Content a.ts x', 'PowerShell').action).toBe('ask');
    expect(planning('git push').action).toBe('deny');
  });

  it('a read-only name is not enough when something else could run or be written', () => {
    for (const command of [
      // The shell turns these words into options or extra files after the check.
      "X='-i s/a/b/ a.ts'; sed -n 5p $X", 'sort {-oa.ts,b.ts}', 'sort -{o,u} a.ts b.ts', 'sort *', 'uniq src/*', 'uniq src/{a,b}.ts', 'git diff {--output=a.ts,HEAD}',
      'sort "$X" a.ts', 'find . $X', 'ls | xargs sort', 'echo -oa.ts | xargs sort b.ts', 'git ls-files | xargs sed -n 5p',
      // Another program with the same name.
      './ls', 'bin/cat a.ts', '/usr/bin/../../ws/repo/ls', 'npx ls', 'npm exec cat', 'python3 -m jq', 'poetry run cat a.ts', 'PATH=.; ls', 'PATH=. ls', 'env ls',
      // Shortened options, and options that write files or run programs.
      'sort --outp=a.ts b.ts', 'sort --o a.ts b.ts', 'date --se=2020-01-01', 'git diff --outpu=a.ts', 'file --comp a', 'rg --hostname-bin=./x --hyperlink-format=default y',
      "grep --filter='*:./x' y src", 'grep --pager=./x y src', 'grep --save-config=a.ts y', "printf -v 'a[$(id)]' x", "printf -v 'a[1]' x", "test -v 'a[1]'",
      'nohup ls', 'strace -o a.ts ls', '/usr/bin/time -o a.ts ls',
    ]) {
      expect(decideTool(repo, 'Bash', { command }, undefined, { planning: true }).action, command).toBe('ask');
      expect(decideTool(repo, 'Bash', { command }, undefined, { environmentKind: 'production' }).action, command).toBe('ask');
    }
  });

  it('reads quotes, redirections and wrapper options the way the shell does', () => {
    const planning = (command: string, tool = 'Bash') => decideTool(repo, tool, { command }, undefined, { planning: true }).action;
    for (const command of [
      // $'..' has escapes, so the quote after a backslash does not end it.
      "echo $'\\'' ; touch made #'", "echo $(echo $'\\'' ; touch made #')", "cat $'a\\'b' ; rm x #'",
      // -i and -0I: which word is the program depends on knowing every option.
      'echo x | xargs -i touch echo {}', 'ls | xargs -0I cat touch cat', 'ls | xargs --replace touch cat', 'ls | xargs --max-a 1 cat',
      'ls | xargs -e touch cat', 'ls | xargs --unknown cat', 'timeout --unknown 5 cat a.ts', 'nice --unknown cat a.ts', 'nice -2n -n echo -20 touch made', 'nice -5x cat a.ts',
      // The option's value can turn into more words, the program among them.
      'ls | xargs -n {1,touch} cat', 'ls | xargs -n $N cat', 'timeout {5,touch} cat', 'timeout $T cat a.ts', 'timeout -k [15] 5 cat a.ts',
      // Outside the plain shell that is allowed here, whatever the reader makes of it.
      "echo $$'\\' ; touch made #'", "echo $(echo $$'\\' ; touch made #')", "echo $\\\n'\\'' ; touch made #'", 'echo "$\\\n(touch made)"', 'ls \\\n src',
      'ls ${X}', 'ls $[1]', 'ls "${X:=a}"', 'ls $1', "ls $'a'", 'ls $"a"', 'ls `x`', '(ls)', 'ls src # list', 'ls\r', 'ls \u00a0src', "ls 'a", 'ls "a',
      'ls | xargs --process-slot-var=PATH cat', 'time -p touch made', 'coproc cat a.ts',
      // Files written by a redirection.
      'echo hi >& made', 'echo hi >&  made', 'echo hi > 5', 'cat <> made', 'echo hi >\\&1', "echo hi > '&1'", 'echo hi &>\\&5', 'uniq - made', 'uniq a.ts -', 'uniq -c - made', 'uniq -- a.ts -made', 'uniq -- -made',
      // A number is only a descriptor in front of > when it is written plainly; {name}> takes the word away.
      'timeout "5">/dev/null touch cat', "timeout '5'>/dev/null touch cat", 'timeout \\5>/dev/null touch cat', 'timeout 5""</dev/null touch cat',
      'timeout 99999999999999999999>/dev/null touch cat', 'ls | xargs -I {x}>/dev/null cat touch', 'cat a.ts {x}</dev/null',
      'timeout 10>/dev/null touch cat', 'echo hi >10>/dev/null',
      // Options that name a config file with further options, or write files.
      'grep ---evil.cfg x src', 'grep --unknown-option x src', 'grep -Q x', 'tree -R -H . -L 1',
    ]) expect(planning(command), command).toBe('ask');
    for (const command of [
      "echo 'it'\\''s'", '# the sources\nls src', 'grep -rn "foo\\.bar(" src', "find src \\( -name '*.ts' -o -name '*.tsx' \\)", 'ls src; ls test && git status || true', 'ls src 2>&1', 'ls src >&2', 'ls src 2>&-', 'ls src 2>/dev/null 1>&2', 'ls src > /dev/null 2>&1', 'cat < a.ts',
      'git ls-files | xargs -0 -n 1 cat', 'git ls-files | xargs -I {} cat {}', 'git ls-files | xargs -I% cat %', 'git ls-files | xargs -r0n1 wc -l',
      'git ls-files | xargs --max-args=1 cat', 'git ls-files | xargs -i cat {}', 'timeout -k 5 10 cat a.ts', 'nice -n 5 cat a.ts', 'nice -10 cat a.ts',
      "grep -rnE 'a|b' src --include='*.ts' --exclude-dir=node_modules", 'grep -A3 -B 2 x a.ts', 'grep -rne x src', 'grep --color=never -m1 x a.ts', 'tree -L 2 src',
    ]) expect(planning(command), command).toBe('allow');
    // PowerShell runs script blocks passed as arguments, so there the names say little.
    for (const command of ['sort { rm x }', 'ls | cat -Path { rm x }', 'ls']) expect(planning(command, 'PowerShell'), command).toBe('ask');
  });

  it('reads long and nested commands quickly', () => {
    for (const command of ['find . -exec '.repeat(400) + 'ls', 'find . -exec ls \\; '.repeat(400), 'xargs '.repeat(4000) + 'ls', '"$A" '.repeat(20_000), '{'.repeat(20_000), "$'".repeat(5000)]) {
      const start = performance.now();
      decideTool(repo, 'Bash', { command }, undefined, { planning: true });
      expect(performance.now() - start, command.slice(0, 30)).toBeLessThan(1000);
    }
    expect(decideTool(repo, 'Bash', { command: 'find . -exec '.repeat(20) + 'ls' }).action).toBe('ask');
  });

  it('finds the program behind wrapper options in every mode', () => {
    for (const command of [
      'echo x | xargs -i psql echo {}', 'ls | xargs -0I x psql x', 'watch -d psql ls', 'env - psql -c x', 'strace -o ls psql', "echo $'\\'' ; psql -c x #'",
      'ls | xargs --unknown ls', 'timeout {5,node} ls', 'timeout $LIMIT ls', 'time -p knex migrate:latest', 'time ! knex migrate:latest', 'time -f x knex migrate:latest',
      'coproc knex migrate:latest', "echo $$'\\' ; knex migrate:latest #'", "echo $\\\n'\\'' ; knex migrate:latest #'", 'echo "$\\\n(knex migrate:latest)"', '-p ls',
      // What xargs reads decides which program or subcommand runs.
      'cat a | xargs -I status git status', 'cat a | xargs git', 'cat a | xargs git lfs', 'cat a | xargs -I{} git {} x', 'cat a | xargs npm', 'cat a | xargs terraform',
      'cat a | xargs --replace=plan terraform plan', "cat a | xargs -I {} sh -c '{}'", 'cat a | xargs sh -c', 'cat a | xargs bash', 'cat a | xargs nice', 'cat a | xargs npx',
      'cat a | xargs -I ls ls', 'cat a | xargs --process-slot-var=PATH ls',
      'cat a | xargs git -C .', 'cat a | xargs -I X git -C . X', 'cat a | xargs git -c core.pager=cat', 'cat a | xargs git --git-dir .git', 'cat a | xargs git --no-pager',
      'cat a | xargs python manage.py', 'cat a | xargs python3 ./manage.py', 'cat a | xargs php artisan', 'cat a | xargs some-unknown-tool', 'cat a | xargs -I X xargs -I Y git X', 'cat a | xargs -I ls xargs -I Y ls Y', 'cat a | xargs xargs cat',
      'cat a | xargs rm', 'cat a | xargs -I {} rm {}', 'cat a | xargs git reset', 'cat a | xargs git checkout', 'cat a | xargs git branch', 'cat a | xargs git -C . clean',
      'cat a | xargs -I -- rm -- src', 'cat a | xargs -I-- rm -- src', 'cat a | xargs --replace=-- rm -- src', 'cat a | xargs -I - rm -- src',
      // find -exec runs a command of its own, with everything that applies to one.
      'find . -name x -exec xargs -a {} rm \\;', 'find . -name x -exec xargs -a {} git reset \\;', 'find . -exec $TOOL {} \\;', "find . -exec sh -c 'knex migrate:latest' \\;",
      "find . -exec sh -c '$TOOL' \\;", 'find . -execdir timeout $T knex {} +',
      // Where one -exec ends and the next begins has to be plain to see.
      'find . -exec ls "$E" -exec knex migrate:latest \\;', "find . -exec ls $'\\073' -exec knex migrate:latest \\;", 'find . -exec flock + knex migrate:latest \\;', 'find . -exec ls',
      'find . -exec git --namespace + clean -fd \\;', 'find . $E knex migrate:latest \\;', 'find . "$E" knex migrate:latest \\;', "find . $'\\x2dexec' knex migrate:latest \\;", 'find . {-exec,knex} x \\;',
      // {} is a name from the disk: it must not pick what runs.
      'find deploy -exec npm run {} \\;', "find . -exec sh -c 'cat {}' \\;", 'find . -exec {} \\;', 'find . -exec git {} \\;', 'cat a | xargs bash -o pipefail',
    ]) expect(decideTool(repo, 'Bash', { command }).action, command).toBe('ask');
    for (const command of ['git ls-files | xargs -0 -P4 eslint', 'timeout "$LIMIT" npm test', 'timeout 60 npm test', 'timeout -s KILL 60 npm test', 'nice -n 10 npm run build',
      'time npm test', 'time NODE_ENV=test npm test', 'git ls-files -m | xargs git add', 'git ls-files -m | xargs git -C . add', 'git ls-files | xargs npx prettier --check', 'ls | xargs mkdir -p', 'ls *.tmp | xargs rm --', "find . -name '*.tmp' -exec rm {} +", 'find "$DIR" -name "$PATTERN" -type f', 'find . -name "*.ts" -exec git add {} \\; -exec wc -l {} +',  "find . -name '*.ts' -exec grep -l x {} +", "find . -name '*.ts' -exec sh -c 'wc -l \"$1\"' _ {} \\;", 'find src -name x.ts -exec npx prettier --check {} \\;', 'ls *.tmp | xargs -I {} rm -- {}', 'git ls-files | xargs git diff --stat', 'git ls-files -m | xargs -I {} git add {}', "ls | xargs -I {} sh -c 'cat \"$1\"' _ {}",
      'for f in *.ts; do wc -l "$f"; done', 'echo "pid $$"', 'constructor x']) {
      expect(decideTool(repo, 'Bash', { command }).action, command).toBe('allow');
    }
  });

  it('system commands ask, words that only look like them do not', () => {
    for (const command of ['format C:', 'format.com /q d:', 'Format-Volume -DriveLetter D', 'Clear-Disk -Number 1', 'diskpart /s x.txt', 'mkfs.ext4 /dev/sda1']) {
      expect(decideTool(repo, 'PowerShell', { command }).action, command).toBe('ask');
    }
    for (const command of ['npm run format', 'cargo fmt', 'git log --format=%h', 'prettier --check format.ts']) {
      expect(decideTool(repo, 'Bash', { command }).action, command).toBe('allow');
    }
  });

  it('exploring runs without questions while planning', () => {
    for (const command of [
      'ls -la src', 'cat a.ts | head -50', 'grep -rn "retry" src', "find . -name '*.ts' -not -path './node_modules/*'", 'git log --oneline -5',
      'git diff HEAD~1 --stat', "sed -n '10,40p' src/a.ts", "sed -n '5p' src/a.ts", 'wc -l src/*.ts', 'grep -rn x src 2>/dev/null',
      'wc -l *.ts', 'cat "$FILE"', 'ls {src,test}', 'git ls-files | xargs wc -l', 'sort src/*.txt', 'git show HEAD^{commit}', '/usr/bin/ls src', 'timeout 5 grep -rn x src',
      "grep -rn '*' src", 'cat a.ts | sort -u | uniq -c',
    ]) {
      expect(decideTool(repo, 'Bash', { command }, undefined, { planning: true }), command).toEqual({ action: 'allow' });
    }
  });

  it('no tool changes files while planning', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(decideTool(repo, tool, { file_path: 'a.ts' }, undefined, { planning: true })).toMatchObject({ action: 'deny', reason: expect.stringMatching(/planning/) });
      expect(decideTool(repo, tool, { file_path: 'a.ts' }).action).toBe('allow');
    }
    expect(decideTool(repo, 'Read', { file_path: 'a.ts' }, undefined, { planning: true }).action).toBe('allow');
  });

  it('recognises its plans and saved output, and nothing else outside the checkout', () => {
    const own = (tool: string, file: string) => isClaudeCodeFile('/home/agent/.claude', tool, { file_path: file });
    expect(own('Write', '/home/agent/.claude/plans/a.md')).toBe(true);
    expect(own('Read', '/home/agent/.claude/projects/p/s/tool-results/x.txt')).toBe(true);
    for (const [tool, file] of [
      ['Write', '/home/agent/.claude/projects/p/s.jsonl'], ['Write', '/home/agent/.claude/settings.json'], ['Read', '/home/agent/.claude/.credentials.json'],
      ['Read', '/home/agent/.claude/plans/../.credentials.json'], ['Read', '/etc/passwd'], ['Read', 'plans/a.md'], ['Bash', '/home/agent/.claude/plans/a.md'],
    ] as const) expect(own(tool, file), `${tool} ${file}`).toBe(false);
  });
});

describe('existing rules still apply', () => {
  it('denies pushing and credential reads, including quoted spellings', () => {
    expectAll(['git push origin main', "git p''ush", 'git "push"', 'echo $ANTHROPIC_API_KEY', 'printenv', "su''do ls"], 'deny');
    expectAll(['git push origin main'], 'deny', PROD);
  });

  it('does not treat quoted words as an environment dump', () => {
    expect(action('git commit -m "fix env"')).not.toBe('deny');
  });

  it('asks before destructive commands and container tools', () => {
    expectAll(['rm -rf build', 'git reset --hard HEAD~1', 'docker run x', 'gcloud compute instances list'], 'ask');
  });

  it('keeps the default context for callers that pass none', () => {
    expect(decideTool(repo, 'Bash', { command: 'node x.js' })).toEqual({ action: 'allow' });
    expect(decideTool(repo, 'Bash', { command: 'aws ec2 describe-instances' })).toEqual({ action: 'allow' });
    expect(decideTool(repo, 'Bash', { command: 'psql' }).action).toBe('ask');
  });
});

describe('review fixes: allowlist escapes, env dumps, AWS data reads', () => {
  it('protected environments refuse options that make read-only programs run or write things', () => {
    expectAll(['sort --compress-program=sh file', 'sort -T /tmp a', 'sort -o out a', 'tree -o out.txt', 'file -C -m x', 'date -s "2020-01-01"', 'uniq in.txt out.txt'], 'ask', PROD);
    expectAll(['sort -r a.txt', 'tree -L 2', 'file package.json', 'date', 'uniq -c a.txt'], 'allow', PROD);
  });

  it('protected environments ask before running tests (they execute repository code)', () => {
    expectAll(['npm test', 'pnpm test', 'yarn test', 'npx vitest run', 'pytest', 'go test ./...', 'cargo test'], 'ask', PROD);
    expect(action('npm test', DEV)).toBe('allow');
  });

  it('environment dumps are denied even when disguised by quoting', () => {
    expectAll(["p'rint'env", 'pr""intenv', 'env', 'env -0', 'export', 'declare -x', 'set', 'cat /proc/self/environ', 'tr "\0" "\n" < /proc/1/environ'], 'deny');
    expect(action('env NODE_ENV=test npm test')).toBe('allow');
    expect(action('echo "set the value"')).toBe('allow');
  });

  it('AWS reads that return data, code or environment variables need approval', () => {
    for (const c of [
      'aws lambda get-function --function-name f',
      'aws lambda get-function-configuration --function-name f',
      'aws ecs describe-task-definition --task-definition t',
      'aws s3api get-object --bucket b --key k out.json',
      'aws dynamodb get-item --table-name t --key {}',
      'aws cloudformation get-template --stack-name s',
    ]) expect(action(c), c).toBe('ask');
    expect(classifyAws(['aws', 'lambda', 'list-functions']).read).toBe(true);
    expect(action('aws logs tail /aws/lambda/f')).toBe('allow');
  });
});
