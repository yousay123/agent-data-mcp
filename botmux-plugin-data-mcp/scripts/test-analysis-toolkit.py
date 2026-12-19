"""Independent arithmetic/date fixtures only; no model, database or delivery."""
import sys, os, json, tempfile, unittest, subprocess
from pathlib import Path
from decimal import Decimal
from datetime import datetime, timedelta
from contextlib import redirect_stdout
from io import StringIO
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/result-agent/python'))
import dm_analysis as dm

class Toolkit(unittest.TestCase):
    def test_hours_zero_fill_and_bounds(self):
        rows=[{'d':'2034-02-03T02:12:00+02:00','n':'1.25'}, {'d':'2034-02-03T02:38:00+02:00','n':'2.75'}, {'d':'2034-02-03T02:00:00Z','n':9}]
        out=dm.summarize(rows,['n'],date_col='d',period='hour',start='2034-02-03T00:00:00Z',end='2034-02-03T03:00:00Z',changes=True)['periods']
        self.assertEqual([r['totals']['n'] for r in out],[4,0,9,0])
        self.assertEqual(out[2]['comparison']['n'], {'difference':9,'change_pct':None,'status':'zero_baseline'})
        self.assertEqual(rows[0]['n'],'1.25')
        self.assertEqual(out[-1]['comparison']['n']['change_pct'], -100)
    def test_day_week_month_and_empty(self):
        rows=[{'d':'2034-01-01','n':2},{'d':'2034-01-03','n':6}]
        self.assertEqual([r['totals']['n'] for r in dm.summarize(rows,['n'],date_col='d',period='day')['periods']],[2,0,6])
        weeks=dm.summarize([{'d':'2034-01-02','n':5},{'d':'2034-01-17','n':8}],['n'],date_col='d',period='week')['periods']
        self.assertEqual([r['date'] for r in weeks],['2034-01-02','2034-01-09','2034-01-16'])
        self.assertEqual([r['totals']['n'] for r in weeks],[5,0,8])
        months=dm.summarize([{'d':'2033-12-31','n':7},{'d':'2034-02-02','n':11}],['n'],date_col='d',period='month')['periods']
        self.assertEqual([r['date'] for r in months],['2033-12-01','2034-01-01','2034-02-01'])
        self.assertEqual([r['totals']['n'] for r in months],[7,0,11])
        empty=dm.summarize([],['n'],date_col='d',period='day',start='2034-01-01',end='2034-01-02')['periods']
        self.assertEqual([r['totals']['n'] for r in empty],[0,0])
    def test_comparison_yoy_and_zero_baseline(self):
        self.assertEqual(dm.compare('18.75','12.50'),{'difference':Decimal('6.25'),'change_pct':Decimal('50'),'status':'ok'})
        self.assertEqual(dm.compare(0,12)['change_pct'],-100)
        self.assertEqual(dm.compare(3,0)['status'],'zero_baseline')
        self.assertIsNone(dm.compare(3,0)['change_pct'])
        out=dm.summarize([{'d':'2033-02-01','n':8},{'d':'2034-02-01','n':12}],['n'],date_col='d',period='month',year_over_year=True)['periods']
        self.assertEqual(out[-1]['year_over_year']['n'],{'difference':4,'change_pct':50,'status':'ok'})
        bounded=dm.summarize([{'d':'2033-02-01','n':8},{'d':'2034-02-01','n':12}],['n'],date_col='d',period='month',start='2034-02-01',end='2034-02-01',year_over_year=True)['periods']
        self.assertEqual(bounded[0]['year_over_year']['n']['change_pct'],50)
        leap=dm.summarize([{'d':'2036-02-29','n':3}],['n'],date_col='d',period='day',year_over_year=True)['periods']
        self.assertEqual(leap[0]['year_over_year']['n']['status'],'missing_baseline')
    def test_group_shares_and_stable_top_n(self):
        rows=[{'g':'C','n':4},{'g':'B','n':4},{'g':'A','n':4}]
        out=dm.summarize(rows,['n'],group_by='g',top_n=2,rank_by='n',shares=True)
        self.assertEqual([r['group'].get('g') for r in out['groups']],['A','B',None])
        self.assertEqual(out['totals']['n'],12)
        self.assertTrue(all(abs(r['shares_pct']['n']-Decimal('33.3333'))<Decimal('.00001') for r in out['groups']))
    def test_bad_measure_never_partial_and_bad_time_advisory(self):
        out=dm.summarize([{'d':'2034-01-01','n':3},{'d':'2034-01-02','n':'bad'}],['n'],date_col='d',period='day')
        self.assertEqual(out['totals'],{})
        self.assertTrue(all(r['totals']=={} for r in out['periods']))
        out=dm.summarize([{'d':'bad','n':3}],['n'],date_col='d',period='day')
        self.assertEqual(out['totals']['n'],3); self.assertEqual(out['periods'],[])
    def test_table_excel_and_native_share_the_same_rows(self):
        from openpyxl import load_workbook
        raw=[{'d':'2034-03-01','a':'2.15','b':5},{'d':'2034-03-03','a':'3.25','b':7}]
        summary=dm.summarize(raw,['a','b'],date_col='d',period='day')
        rows=[{'date':p['date'],**p['totals']} for p in summary['periods']]
        for mark in ['line','bar']:
            spec=dm.chart(rows,'date',['a','b'],kind=mark,format='vega-lite')['spec']
            self.assertEqual(len(spec['data']['values']),6)
            self.assertEqual([p['metric'] for p in spec['data']['values']],['a','b']*3)
            self.assertEqual([p['value'] for p in spec['data']['values']],[2.15,5,0,0,3.25,7])
            self.assertEqual(set(spec['encoding']['color']),{'field','type','title'})
            with tempfile.TemporaryDirectory() as directory:
                file=Path(directory)/'synthetic.xlsx'; output=StringIO()
                with redirect_stdout(output): text=dm.render_reply(rows=rows,excel_path=file,chart_spec=spec)
                self.assertIn('| 2034-03-02 | 0 | 0 |',text)
                book=load_workbook(file,data_only=True); actual=list(book.active.values);book.close()
                self.assertEqual(len(actual),len(rows)+1)
                self.assertEqual(actual[0],('date','a','b'));self.assertEqual(actual[2],('2034-03-02',0,0))
                self.assertEqual(actual[3],('2034-03-03',3.25,7))
                decoded=json.loads(text.split('```vega-lite\n')[1].split('\n```')[0])
                self.assertEqual(decoded,spec)
                figure=dm.chart(rows,'date',['a','b'],kind=mark,format='vega-lite')
                with redirect_stdout(StringIO()): wrapped=dm.render_reply(rows=rows,chart_spec=figure)
                self.assertEqual(wrapped,text)
                self.assertIn('spec',figure)  # Rendering does not mutate the caller's chart result.
                self.assertEqual(output.getvalue(),text+'\n')
                self.assertEqual(dm.check(rows,totals=summary['totals'])['warnings'],[])
    def test_excel_import_uses_builtin_mime_types_and_restores_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            forbidden=Path(directory)/'synthetic-mime.types';forbidden.write_text('application/synthetic synthetic')
            output=Path(directory)/'synthetic.xlsx'
            # A fresh interpreter must hit the import inside render_reply first.
            code="""import sys,builtins,mimetypes
import dm_analysis as dm
forbidden,output=sys.argv[1:];mimetypes.knownfiles=[forbidden];calls=[]
original=builtins.open
def controlled(file,*args,**kwargs):
    if str(file)==forbidden:
        calls.append(str(file));raise PermissionError('synthetic MIME file is outside task')
    return original(file,*args,**kwargs)
builtins.open=controlled
text=dm.render_reply(rows=[{'n':7}],excel_path=output)
assert '| 7 |' in text and not calls
assert mimetypes.knownfiles==[forbidden]
from openpyxl import load_workbook
book=load_workbook(output,data_only=True);assert book.active['A2'].value==7;book.close()
"""
            run=subprocess.run([sys.executable,'-B','-c',code,str(forbidden),str(output)],env={**os.environ,'PYTHONPATH':str(Path(dm.__file__).parent)},capture_output=True,text=True,timeout=10)
            self.assertEqual(run.returncode,0,run.stderr)

    def test_extreme_last_bucket_and_excel_literal_text(self):
        out=dm.summarize([{'d':'9999-12-31','n':7}],['n'],date_col='d',period='day',start='9999-12-31',end='9999-12-31')['periods']
        self.assertEqual([r['totals']['n'] for r in out],[7])
        from openpyxl import load_workbook
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'literal.xlsx'
            with redirect_stdout(StringIO()):dm.render_reply(rows=[{'=header':'=2+3','n':5}],excel_path=file)
            book=load_workbook(file,data_only=False)
            self.assertEqual(book.active['A1'].value,'=header');self.assertEqual(book.active['A1'].data_type,'s')
            self.assertEqual(book.active['A2'].value,'=2+3');self.assertEqual(book.active['A2'].data_type,'s');book.close()
            book=load_workbook(file,data_only=True);self.assertEqual(book.active['A2'].value,'=2+3');book.close()

    def test_exact_native_json_and_telemetry(self):
        value=Decimal('9007199254740993.123456789')
        scaled = Decimal('7.2500')
        whole = Decimal('11.000')
        figure = dm.chart([{'x': 'A', 'n': value}, {'x': 'B', 'n': scaled}, {'x': 'C', 'n': whole}],
                          'x', ['n'], format='vega-lite')
        plain = json.loads(json.dumps(figure['spec'], allow_nan=False))
        values = [p['value'] for p in plain['data']['values']]
        self.assertEqual([type(value) for value in values], [float, float, int])
        self.assertEqual(values, [float(value), float(scaled), int(whole)])
        native_json = figure['spec_json']
        decoded = json.loads(native_json, parse_float=Decimal)
        self.assertEqual([p['value'].as_tuple() for p in decoded['data']['values']],
                         [value.as_tuple(), scaled.as_tuple(), whole.as_tuple()])
        with redirect_stdout(StringIO()): text=dm.render_reply(chart_spec=figure)
        self.assertEqual(text.split('```vega-lite\n')[1].split('\n```')[0], native_json)
        self.assertIn(str(value),text)
        figure['spec']['title'] = 'Edited synthetic chart'
        figure['spec']['data']['values'][0]['value'] = 5
        with redirect_stdout(StringIO()): edited=dm.render_reply(chart_spec=figure)
        self.assertEqual(json.loads(edited.split('```vega-lite\n')[1].split('\n```')[0]), figure['spec'])
        from openpyxl import load_workbook
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'exact.xlsx'
            with redirect_stdout(StringIO()): dm.render_reply(rows=[{'n':value}],excel_path=file)
            book=load_workbook(file,data_only=True); self.assertEqual(book.active['A2'].value,str(value)); book.close()
        with tempfile.TemporaryDirectory() as folder:
            file=Path(folder)/'events';file.touch();old=os.environ.get('DM_ANALYSIS_AUDIT_FILE');os.environ['DM_ANALYSIS_AUDIT_FILE']=str(file)
            try: dm.compare(6,4)
            finally:
                if old is None:os.environ.pop('DM_ANALYSIS_AUDIT_FILE')
                else:os.environ['DM_ANALYSIS_AUDIT_FILE']=old
            self.assertEqual(json.loads(file.read_text()),{'use':'compare'})

    def test_task_startup_preserves_runtime_sitecustomize(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            untrusted, runtime, packages = (root / name for name in ('untrusted', 'runtime', 'packages'))
            for entry in (untrusted, runtime, packages):
                entry.mkdir()
            (untrusted / 'sitecustomize.py').write_text('raise AssertionError("must not load task hook")\n')
            (runtime / 'sitecustomize.py').write_text(
                'import mimetypes, sys, site\nfrom pathlib import Path\n'
                'assert not mimetypes.knownfiles\n'
                'assert sys.modules[__name__].__file__ == __file__\n'
                'site.addsitedir(str(Path(__file__).resolve().parent.parent / "packages"))\n'
            )
            (packages / 'synthetic_runtime_package.py').write_text('value = 29\n')
            helper = str(Path(dm.__file__).parent)
            code = """import mimetypes, site, sys, sysconfig
helper, untrusted, runtime = sys.argv[1:]
sys.path[:0] = [helper, untrusted, runtime]
sysconfig.get_path = lambda name: runtime
site.getsitepackages = lambda: []
import sitecustomize
import synthetic_runtime_package
assert synthetic_runtime_package.value == 29
assert not mimetypes.knownfiles
assert mimetypes.guess_type('sample.png')[0] == 'image/png'
"""
            run = subprocess.run([sys.executable, '-B', '-I', '-S', '-c', code, helper, str(untrusted), str(runtime)],
                                 capture_output=True, text=True, timeout=10)
            self.assertEqual(run.returncode, 0, run.stderr)

if __name__=='__main__':unittest.main()
