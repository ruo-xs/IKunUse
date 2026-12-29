"""Run with python -B test/desktop_smoke.py. Only synthetic rows are used."""
import json
import os
from pathlib import Path
import sys
import time
if sys.platform!='win32': os.environ.setdefault('QT_QPA_PLATFORM','offscreen')
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'plugins'/'ikunuse'/'src'))
from desktop import Qt, Desktop, create_app, session_quota
from PySide6.QtCore import QPoint
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QLabel

app=create_app()
ui=Desktop()
for view in [ui.floating,ui.history]:
    view.setAttribute(Qt.WA_DontShowOnScreen)
now=int(time.time()*1000)
reset=now//1000+86400
rows=[dict(session=k,turn=str(i),tokens=1000+i,ts=now-i*30000,state='done',share='0.1%',
           opening=70,closing=69,startReset=reset,endReset=reset,used=500,capacity=1000)
      for k in ['11111111','22222222'] for i in range(4)]
data=dict(rows=rows,week=dict(left=69,reset=reset),checked=now)
ui.render(data)
ui.show_float()
version=json.loads((Path(__file__).resolve().parents[1]/'package.json').read_text(encoding='utf-8'))['version']
assert 'v'+version in ui.floating.windowTitle()
badge=next(b for b in ui.floating.face.findChildren(QLabel) if b.toolTip()=='v'+version)
assert badge.isVisible() and badge.text()==badge.fontMetrics().elidedText(badge.toolTip(),Qt.ElideRight,badge.width()-4)
ui.floating.open_history()
app.processEvents()
assert ui.history.table.rowCount()==4 and len(ui.sessions)==2
assert '1 个百分点' in session_quota(ui.history.rows,data)
share=dict(units=250000,tokens=1000,start=now-5000,end=now,reset=reset)
weekly=dict(shares={'111111110':share},totals=[dict(reset=reset,unassigned=0)])
ui.render(dict(data,weekly=weekly))
assert ui.history.table.item(0,6).text()=='≈0.25%'
for interval in [(now-6000,now-5000),(now, None),(now-10000,now-7000)]:
    ui.render(dict(data,weekly=dict(weekly,pending=[interval])))
    assert ui.history.table.item(0,6).text()=='≈0.25%'
for interval in [(now-1000,None),(now-7000,now-4999),(now-4000,now-2000)]:
    ui.render(dict(data,weekly=dict(weekly,pending=[interval])))
    assert ui.history.table.item(0,6).text()=='待结算'
    assert ui.history.table.item(0,3).text()=='0.1%'
ui.render(data)
assert ui.history.table.item(0,6).text()=='—'
assert not ui.floating.grab().isNull() and not ui.history.grab().isNull()
QTest.mouseClick(ui.history.chart,Qt.LeftButton,pos=QPoint(110,60))
assert ui.history.table.currentRow()==3
ui.history.search.setText('2222')
assert ui.history.list.count()==1 and ui.history.current=='22222222'
ui.floating.choose('22222222')
ui.render(dict(data,rows=[dict(rows[0],tokens=3000),*rows[1:]]))
assert ui.floating.active()=='22222222'
ui.history.search.clear()
ui.history.list.setCurrentRow(0)
assert ui.history.table.item(0,2).text()=='3,000'
assert ui.history.device_status.isVisible() and '本机' in ui.history.device_status.text()
local=dict(id='12345678',name='工作电脑',online=True,local=True,active=0,rows=[])
ui.render(dict(data,network=dict(status='online',online=1,active=0,devices=[local])))
assert ui.history.device_status.isVisible() and '在线设备  1 台' in ui.history.device_status.text()
assert ui.history.source.isVisible() and '工作电脑' in ui.history.source.currentText()
assert ui.history.source.count()==1 and ui.history.remote is None and ui.history.table.rowCount()==4
remote=dict(id='abcd1234',name='第二台设备',online=True,local=False,active=1,left=62,tokens=8100,
            rows=[dict(rows[0],session='33333333',state='active',tokens=599)])
ui.render(dict(data,network=dict(status='online',online=2,active=1,devices=[local,remote])))
app.processEvents()
assert '在线设备  2 台' in ui.history.device_status.text() and ui.history.source.isEnabled()
assert ui.floating.height()>309 and ui.history.source.count()==2
assert not ui.floating.grab().isNull()
ui.history.source.setCurrentIndex(1)
assert ui.history.current=='33333333' and ui.history.table.item(0,2).text()=='599'
assert ui.floating.active()=='22222222' and '62%' in ui.history.period.text()
synced=dict(remote,active=0,rows=[dict(remote['rows'][0],state='synced')])
remote_share=dict(share,device=remote['id'],tokens=599)
ledger=dict(weekly,local=local['id'],shares={'333333330':remote_share})
stale=dict(share,device=local['id'],end=now-1000)
revised=dict(ledger,shares={'333333330':remote_share,'111111110':stale})
ui.render(dict(data,rows=[dict(rows[0],updated=now,started=now-4000),*rows[1:]],
               network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=revised)))
assert ui.history.table.item(0,6).text()=='待结算'
assert ui.sessions['11111111'][0]['waiting']
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=ledger)))
assert ui.history.table.item(0,6).text()=='≈0.25%'
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=dict(ledger,pending=[[now-1,None]]))))
assert ui.history.table.item(0,6).text()=='待结算'
ui.render(dict(data,network=dict(status='online',online=1,active=0,devices=[local,dict(remote,online=False,rows=[])])))
assert '在线设备  1 台' in ui.history.device_status.text() and '离线' in ui.history.source.currentText()
ui.render(dict(data,network=dict(status='offline')))
assert '同步离线' in ui.history.device_status.text() and ui.history.source.count()==1
assert ui.history.remote is None and '33333333' not in ui.history.sessions
ui.render({'rows':[],'error':'offline'})
assert ui.floating.active() is None and ui.history.table.rowCount()==0
if sys.platform=='win32':
    from tempfile import TemporaryDirectory
    from unittest.mock import Mock, patch
    import windows_follow as w
    # Hidden, owned and tool windows must not keep the dashboard running.
    with patch.object(w,'win32gui') as gui, patch.object(w,'win32process') as proc, \
         patch.object(w.win32api,'OpenProcess',side_effect=[w.win32api.error(),1,2,3]):
        handles=[1,2,3,4,5]
        gui.EnumWindows.side_effect=lambda check,arg:[check(h,arg) for h in handles]
        gui.IsWindowVisible.side_effect=lambda h:h!=1
        gui.GetWindow.side_effect=lambda h,flag:h==2
        gui.GetWindowLong.side_effect=lambda h,flag:w.win32con.WS_EX_TOOLWINDOW if h==3 else 0
        proc.GetModuleFileNameEx.side_effect=['codex.exe','ChatGPT.exe','CHATGPT.EXE']
        assert not w.chatgpt_open()
        handles[:]=[6,7]
        assert w.chatgpt_open()
        handles.remove(6)
        assert w.chatgpt_open()
    app.setQuitOnLastWindowClosed(False)
    def start_test_worker():
        if not ui.worker.processId():
            ui.worker.start(sys.executable,['-c','import sys; sys.stdin.read()'])
            assert ui.worker.waitForStarted(2000)
    ui.refresh=start_test_worker
    ui.history.hide()
    ui.floating.hide()
    with TemporaryDirectory() as folder, patch.object(w,'INSTANCE',w.INSTANCE+str(os.getpid())), \
         patch.object(w,'CHOICE',Path(folder)/'prefs'/'follow-choice'), \
         patch.object(w,'STARTUP',Path(folder)/'test.lnk'), patch.object(w,'chatgpt_open') as host:
        with patch.object(w.subprocess,'Popen') as launch:
            w.configure(True,initial=True)
            assert w.CHOICE.read_text()=='on' and w.ours(w.shortcut())
            w.configure(True,initial=True)
            launch.assert_called_once()
        primary,second=w.Follow(),w.Follow()
        assert primary.primary and not second.primary
        controller=Mock()
        def tick(opened):
            host.return_value=opened
            primary.poll(controller,ui)
        tick(False)
        assert not ui.floating.isVisible() and not ui.worker.processId()
        tick(True)
        assert ui.floating.isVisible() and ui.worker.processId()
        ui.floating.close()
        tick(True)
        assert not ui.floating.isVisible() and not ui.worker.processId()
        second.request(['--history'])
        tick(True)
        assert ui.floating.isVisible() and ui.history.isVisible()
        ui.render(data)
        tick(False)
        assert not ui.floating.isVisible() and not ui.history.isVisible()
        assert not ui.worker.processId() and not ui.sessions and not ui.history.rows
        tick(True)
        assert ui.floating.isVisible() and ui.worker.processId()
        controller.quit.assert_not_called()
        ui.render(data)
        second.request(['--history'])
        tick(False)
        assert ui.history.isVisible() and not ui.sessions and not ui.history.rows
        tick(True)
        link=w.shortcut()
        link.Arguments='--other-install'
        link.Save()
        try: w.configure(False)
        except SystemExit: pass
        else: raise AssertionError('removed an unrelated shortcut')
        assert w.STARTUP.exists()
        primary.stamp=None
        tick(True)
        assert not ui.worker.processId() and not primary.enabled
        link.Arguments=w.subprocess.list2cmdline(w.ARGS)
        link.Save()
        with patch.object(Path,'unlink',side_effect=PermissionError):
            try: w.configure(False)
            except PermissionError: pass
            else: raise AssertionError('failed deletion reported as disabled')
        assert w.STARTUP.exists() and w.CHOICE.read_text()=='on'
        w.configure(False)
        tick(True)
        assert not ui.worker.processId() and not w.STARTUP.exists()
        assert controller.quit.called
        with patch.object(w.subprocess,'Popen') as launch:
            w.configure(True,initial=True)
            assert w.CHOICE.read_text()=='off' and not w.STARTUP.exists()
            launch.assert_not_called()
            w.configure(True)
            assert w.CHOICE.read_text()=='on' and w.STARTUP.exists()
            launch.assert_called_once()
print('Desktop smoke test passed')
