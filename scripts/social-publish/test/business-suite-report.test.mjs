import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { reportSql, validateReport, sourceRange, dailySeries, nativePeriod, postSnapshot, IG_ID, verifyDailyReadback } from '../business-suite-report.mjs'
import { reportStatements, d1Query } from '../business-suite-import.mjs'
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8')
// All numbers, captions and links in these tests are invented.
const url='https://business.facebook.com/latest/insights/results?'+new URLSearchParams({business_id:'315859855990883',asset_id:'569987303404898',platform:'Instagram',time_range:encodeURIComponent(JSON.stringify({start:'2026-10-01',end:'2026-10-02'}))})
const capture=()=>({url,captured_at:'2026-10-03T14:00:00.000Z',text:'\nInstagram\nOct 1, 2026 – Oct 2, 2026',tables:Array.from({length:6},()=> '\t1790838000\t1790924400\nPrimary\t10\t0')})
const report=()=>({version:1,account:'630',instagram_id:IG_ID,captured_at:'2026-10-03T14:00:00.000Z',through_day:'2026-10-02',daily:[{day:'2026-10-01',metric:'reach',value:10,observed_at:'2026-10-03T14:00:00.000Z'}],periods:[{start:'2026-10-01',end:'2026-10-02',days:2,reach_rounded:false,metrics:{unique_reach:11,instagram_views:20,facebook_crosspost_views:0,content_interactions:3,profile_visits:2,link_clicks:1,follows:1,unfollows:0}}],snapshot:{start:'2026-10-01',end:'2026-10-02',observed_at:'2026-10-03T14:00:00.000Z',posts:Array.from({length:12},(_,i)=>({identity_key:'invented-'+i,published_day:'2026-10-01',observed_at:'2026-10-03T14:00:00.000Z'}))}})
test('bound import handles reports beyond SQL text limits and preserves newer values',()=>{
 const db=new DatabaseSync(':memory:');db.exec(read('../worker/migrations/0001_instagram_insights.sql'));db.exec(read('../worker/migrations/0003_business_suite_reports.sql'))
 const r=report();r.snapshot.posts[0].caption="Invented ' caption ".repeat(10000)
 assert.ok(JSON.stringify(r).length>100000)
 const apply=x=>{for(const {sql,params} of reportStatements(x)){assert.ok(Buffer.byteLength(sql)<100000);db.prepare(sql).run(...params)}}
 apply(r);apply(r)
 assert.deepEqual(JSON.parse(db.prepare('SELECT report_json FROM business_suite_reports').get().report_json),r)
 const older=report();older.captured_at='2026-10-02T14:00:00.000Z';older.daily[0].observed_at=older.captured_at;older.daily[0].value=3;apply(older)
 verifyDailyReadback(r.daily,db.prepare('SELECT day,metric,value,last_observed_at FROM account_metric_days').all())
 assert.equal(db.prepare('SELECT COUNT(*) n FROM account_metric_days').get().n,1)
})
test('D1 client binds JSON and refuses HTTP or nested failures without leaking provider messages',async()=>{
 const config={accountId:'a'.repeat(32),databaseId:'test',token:'invented-secret',sql:'SELECT ?1',params:['large-json']}
 const success=await d1Query(config,async(url,options)=>{assert.ok(url.includes('/accounts/'+config.accountId+'/'));assert.deepEqual(JSON.parse(options.body),{sql:config.sql,params:config.params});return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:[{value:1}]}]})}})
 assert.deepEqual(success,[{value:1}])
 for(const body of [{success:false,errors:[{code:10000,message:'invented-secret'}]},{success:true,result:[{success:false}]}])await assert.rejects(d1Query(config,async()=>({ok:true,status:200,json:async()=>body})),e=>e.message.includes('D1 query failed')&&!e.message.includes('invented-secret'))
 await assert.rejects(d1Query({...config,accountId:undefined}),/CLOUDFLARE_ACCOUNT_ID/)
})
test('chart parsing keeps observed zero and verifies rendered dates/platform and asset',()=>{
 assert.equal(dailySeries(capture()).length,12)
 assert.equal(dailySeries(capture())[1].value,0)
 for(const change of [x=>x.text=x.text.replace('Instagram','Facebook'),x=>x.url=x.url.replace('569987303404898','123'),x=>x.text=x.text.replace('Oct 2','Oct 3')]){const x=capture();change(x);assert.throws(()=>sourceRange(x))}
 const x=capture();x.tables[0]='\t1790838000\nPrimary\t10\t1';assert.throws(()=>dailySeries(x),/Invalid chart/)
})
test('report validation rejects duplicate days, invalid values and incomplete snapshots',()=>{
 assert.equal(validateReport(report()).account,'630')
 for(const change of [x=>x.daily.push(x.daily[0]),x=>x.daily[0].value=null,x=>x.snapshot.posts.pop(),x=>x.instagram_id='wrong',x=>x.periods[0].days=3]){const r=report();change(r);assert.throws(()=>validateReport(r))}
})
test('real SQLite schema imports rerun safely, preserve API rows and reject older revisions',()=>{
 const db=new DatabaseSync(':memory:');db.exec(read('../worker/migrations/0001_instagram_insights.sql'));db.exec(read('../worker/migrations/0003_business_suite_reports.sql'))
 db.exec("INSERT INTO account_metric_days VALUES ('630','2026-10-01','reach',8,'graph_api','t','t')")
 const r=report();db.exec(reportSql(r));db.exec(reportSql(r))
 assert.equal(db.prepare('SELECT COUNT(*) n FROM business_suite_reports').get().n,1)
 r.captured_at='2026-10-04T14:00:00.000Z';r.daily[0].value=12;r.daily[0].observed_at=r.captured_at;db.exec(reportSql(r))
 db.exec(reportSql(report()))
 assert.equal(db.prepare("SELECT value FROM account_metric_days WHERE source='business_suite'").get().value,12)
 r.captured_at='2026-10-05T14:00:00.000Z';r.daily=[];db.exec(reportSql(r))
 assert.equal(db.prepare("SELECT value FROM account_metric_days WHERE source='business_suite'").get().value,12)
 assert.equal(db.prepare("SELECT value FROM account_metric_days WHERE source='graph_api'").get().value,8)
 assert.equal(JSON.parse(db.prepare('SELECT report_json FROM business_suite_reports ORDER BY captured_at DESC LIMIT 1').get().report_json).periods[0].metrics.unique_reach,11)
})
test('post identity survives control labels changing; wrong filter refuses import',()=>{
 const c={...capture(),filter:'Instagram Feed',sort:'descending',rows:Array.from({length:12},(_,i)=>({cells:[`Invented caption ${i}\nReel\n630volleyball\nBoost\nOpen Dropdown\n​`,'Thu Oct 1, 12:00pm',String(100-i),'10','--','3','2','1','0','0','--','--','--','--','2s'],links:[]}))}
 const first=postSnapshot(c);c.rows[0].cells[0]=c.rows[0].cells[0].replace('\nBoost','');const second=postSnapshot(c,first.posts)
 assert.equal(first.posts[0].identity_key,second.posts[0].identity_key)
 c.filter='All content';assert.throws(()=>postSnapshot(c),/filter/)
})

test('a missing ranked views cell fails rather than promoting the thirteenth post',()=>{
 const c={...capture(),filter:'Instagram Feed',sort:'descending',rows:Array.from({length:13},(_,i)=>({cells:[`Caption ${i}\nReel\n630volleyball`,'Thu Oct 1, 12:00pm',i===0?'--':String(100-i),'10','--','3','2','1','0','0','--','--','--','--','2s']}))}
 assert.throws(()=>postSnapshot(c),/numeric views/)
})

test('retained post metrics keep their earlier reading time',()=>{
 const c={...capture(),filter:'Instagram Feed',sort:'descending',rows:Array.from({length:12},(_,i)=>({cells:[`Caption ${i}\nReel\n630volleyball`,'Thu Oct 1, 12:00pm',String(100-i),'10','--','3','2','1','4','0','--','--','--','--','2s']}))}
 const old=postSnapshot(c);c.captured_at='2026-10-04T14:00:00.000Z';c.rows[0].cells[8]='--';const fresh=postSnapshot(c,old.posts)
 assert.equal(fresh.posts[0].metrics.shares,4)
 assert.equal(fresh.posts[0].metric_observed_at.shares,old.observed_at)
 assert.deepEqual(fresh.posts[0].retained_metrics,['shares'])
})

test('report rejects noncanonical timestamps, invalid snapshot dates and alien period metrics',()=>{
 for(const change of [r=>r.daily[0].observed_at='9/30/2026',r=>r.captured_at='2026-10-03T14:00:00Z',r=>r.snapshot.start='2026-02-30',r=>r.periods[0].metrics={wrong_metric:1}]){const r=report();change(r);assert.throws(()=>validateReport(r))}
})

test('the runner readback rejects older noncanonical stored dates and accepts real newer revisions',()=>{
 const expected=report().daily
 assert.throws(()=>verifyDailyReadback(expected,[{day:'2026-10-01',metric:'reach',value:1,last_observed_at:'9/30/2026'}]),/mismatch/)
 assert.throws(()=>verifyDailyReadback(expected,[{day:'2026-10-01',metric:'reach',value:1,last_observed_at:'bad'}]),/mismatch/)
 assert.equal(verifyDailyReadback(expected,[{day:'2026-10-01',metric:'reach',value:12,last_observed_at:'2026-10-04T14:00:00.000Z'}]),1)
})

// An unavailable follower period renders five charts, not a sixth zero series.
test('explicit unavailable follower card permits five charts and null period flows',()=>{
 const x=capture();x.tables.pop();x.text+='\nViews\nExport\n2 views\n18 views\nReach\nExport\n11\nFollows\nExport\n‑‑\nNo activity during selected date range\nPlease select a different date range and try to load your report again.'
 const a={...x,url:x.url.replace('/results?','/people?')+'&audience_tab=trends',text:'\nInstagram\nOct 1, 2026 – Oct 2, 2026\nFollowers breakdown\nFollows\n‑‑\nUnfollows\n‑‑\nFollowers\nLifetime\n100'}
 assert.equal(dailySeries(x).length,10)
 const p=nativePeriod(x,a);assert.equal(p.metrics.follows,null);assert.equal(p.metrics.unfollows,null);assert.equal(p.metrics.instagram_views,18)
 assert.throws(()=>dailySeries({...x,text:x.text.replace('Follows\nExport\n‑‑','Follows\nExport\n5')}),/six Results/)
 assert.throws(()=>dailySeries({...x,tables:x.tables.slice(1)}),/six Results/)
 assert.throws(()=>nativePeriod(x,{...a,text:a.text.replace('Unfollows\n‑‑','Unfollows\nunknown')}),/period values/)
 assert.throws(()=>nativePeriod(x,{...a,text:a.text.replace('Follows\n‑‑','Follows\n0')}),/follows differ/)
})
// December 4, 2026: Audience had yesterday's follows from 11 a.m.; the Results chart did not.
test('a half-published last day is taken out of both totals exactly, and nothing else is forgiven',()=>{
 const x=capture();x.text+='\n18 views\n2 views\nReach\nExport\n11'
 const index=dailySeries(x).map(r=>r.metric).filter((m,i,a)=>a.indexOf(m)===i).indexOf('follows')
 x.tables[index]='\t1790838000\t1790924400\nPrimary\t4\t‑‑'
 const audience=(follows,unfollows)=>({...x,url:x.url.replace('/results?','/people?')+'&audience_tab=trends',text:`\nInstagram\nOct 1, 2026 – Oct 2, 2026\nFollowers breakdown\nFollows\n${follows}\nUnfollows\n${unfollows}\nFollowers\nLifetime\n100`})
 const pending={day:'2026-10-02',follows:3,unfollows:6}
 const p=nativePeriod(x,audience(7,8),pending)
 assert.equal(p.metrics.follows,4);assert.equal(p.metrics.unfollows,2);assert.equal(p.follower_through,'2026-10-01')
 assert.throws(()=>nativePeriod(x,audience(7,8)),/follows differ/,'without a pending day the totals disagree')
 assert.throws(()=>nativePeriod(x,audience(8,8),pending),/follows differ/,'one follow out is still a disagreement')
 assert.throws(()=>nativePeriod(x,audience(7,8),{...pending,day:'2026-10-01'}),/follows differ/,'only the last day can be pending')
 assert.throws(()=>nativePeriod(x,audience(7,5),pending),/lower than the pending day/)
})
