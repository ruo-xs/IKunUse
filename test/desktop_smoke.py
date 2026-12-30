"""Run with python -B test/desktop_smoke.py. Only synthetic rows are used."""
import json
import os
from pathlib import Path
import sys
import time
from tempfile import TemporaryDirectory
from unittest.mock import patch
if sys.platform!='win32': os.environ.setdefault('QT_QPA_PLATFORM','offscreen')
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'plugins'/'ikunuse'/'src'))
from desktop import Qt, Desktop, Floating, create_app, session_quota, TEAL, PURPLE
from PySide6.QtCore import QEvent, QPoint, QPointF, QRect, QSettings
from PySide6.QtGui import QEnterEvent, QMouseEvent
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QLabel

app=create_app()
prefs=TemporaryDirectory()
settings=QSettings(str(Path(prefs.name)/'desktop.ini'),QSettings.IniFormat)
patch('desktop.QSettings',return_value=settings).start()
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
def check_taskbar():
    if sys.platform!='win32': return
    for window in (ui.floating,ui.history):
        assert window.windowType()==Qt.Tool
        assert window.testAttribute(Qt.WA_QuitOnClose)
        if app.platformName()=='windows':
            import win32con,win32gui
            flags=win32gui.GetWindowLong(int(window.winId()),win32con.GWL_EXSTYLE)
            assert flags & win32con.WS_EX_TOOLWINDOW and not flags & win32con.WS_EX_APPWINDOW

check_taskbar()
for pinned in (False,True):
    ui.floating.toggle_pin()
    assert ui.floating.pinned==pinned and ui.floating.isVisible()
    check_taskbar()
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
for state in ['pending','unfinished']:
    uncertain=dict(rows[1],state=state,started=now-6000,ts=now-1500)
    ui.render(dict(data,rows=[rows[0],uncertain,*rows[2:]],weekly=weekly))
    assert ui.history.table.item(0,6).text()=='待结算'
    assert ui.history.table.item(0,3).text()=='0.1%'
segmented=dict(share,segments=[[now-5000,now-4500],[now-1500,now]],average=True)
ui.render(dict(data,rows=[dict(rows[0],segmentCount=2),*rows[1:]],
               weekly=dict(weekly,shares={'111111110':segmented},pending=[[now-4000,now-2000]])))
assert ui.history.table.item(0,6).text()=='均速≈0.25%' and '均速' in ui.history.note.text()
assert '2 段运行' in ui.history.note.text()
ui.render(dict(data,weekly=dict(weekly,shares={'111111110':segmented},pending=[[now-5000,now-4500]])))
assert ui.history.table.item(0,6).text()=='待结算'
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

# Send events through the panel without moving the user's physical mouse.
floating=ui.floating
tiny=QRect(0,0,400,400)
assert Floating.dock_edge(QRect(19,5,362,390),tiny) is None
assert Floating.dock_edge(QRect(19,10,362,390),tiny)=='bottom'
secondary=QRect(-1920,-300,1920,1040)
assert Floating.dock_edge(QRect(-378,0,362,365),secondary)=='right'
assert Floating.dock_edge(QRect(-379,0,362,365),secondary) is None
area=app.primaryScreen().availableGeometry()
middle=area.center()-floating.rect().center()
floating.move(middle)
def drag_to(target):
    start=floating.face.mapToGlobal(QPoint(65,30))
    stop=start+target-floating.pos()
    for kind,pos,key,buttons in [
        (QEvent.MouseButtonPress,start,Qt.LeftButton,Qt.LeftButton),
        (QEvent.MouseMove,stop,Qt.NoButton,Qt.LeftButton),
        (QEvent.MouseButtonRelease,stop,Qt.LeftButton,Qt.NoButton)]:
        local=floating.face.mapFromGlobal(pos)
        app.sendEvent(floating.face,QMouseEvent(kind,QPointF(local),QPointF(pos),key,buttons,Qt.NoModifier))

def hover():
    point=QPointF(floating.rect().center())
    app.sendEvent(floating,QEnterEvent(point,point,QPointF(floating.geometry().center())))
    assert floating.face.isVisible() and floating.fold_timer.isActive()
    assert area.contains(floating.geometry())

def check_rings():
    # Sample each quadrant in the rendered widget, accounting for high-DPI screens.
    def colors(image,radius):
        mid=image.width()/2
        d=radius*image.devicePixelRatio()/2**0.5
        return [image.pixelColor(int(mid+x*d),int(mid+y*d)).name()
                for x,y in [(1,-1),(1,1),(-1,1),(-1,-1)]]
    def snapshot(left,used,expires=reset):
        # The pinned session is second in the list and differs from the newest one.
        ui.render(dict(data,week=dict(left=left,reset=expires),
                       rows=[rows[0],dict(rows[4],used=used,capacity=100)]))
        return floating.tab.grab().toImage()
    track='#e3e8f1'
    rings=snapshot(75,25)
    assert colors(rings,24)==[TEAL,TEAL,TEAL,track]
    assert colors(rings,18.5)==[PURPLE,track,track,track]
    assert floating.tab.accessibleDescription()=='周额度剩余 75%，上下文占用 25%'
    rings=snapshot(0,120)
    assert colors(rings,24)==[track]*4 and colors(rings,18.5)==[PURPLE]*4
    rings=snapshot(100,0)
    assert colors(rings,24)==[TEAL]*4 and colors(rings,18.5)==[track]*4
    expired=snapshot(75,None,now//1000-1)
    assert expired==snapshot(None,None) and expired!=snapshot(0,0)

for edge,target in [
        ('left',QPoint(area.left()+12,middle.y())),
        ('right',QPoint(area.right()-floating.width()+1,middle.y())),
        ('top',QPoint(middle.x(),area.top()-5)),
        ('bottom',QPoint(middle.x(),area.bottom()-floating.height()+1))]:
    drag_to(target)
    assert floating.edge==edge and floating.tab.isVisible(), (edge,floating.geometry())
    check_taskbar()
    assert floating.size()==floating.tab.size() and not floating.face.isVisible()
    docked=floating.geometry()
    assert area.contains(docked)
    if edge=='left': check_rings()
    ui.render(data)
    assert floating.geometry()==docked
    hover()
    ui.render(dict(data,network=dict(status='online',online=2,active=1,devices=[local,remote])))
    assert area.contains(floating.geometry()) and floating.height()>329
    with patch('desktop.QCursor') as cursor:
        cursor.pos.return_value=floating.geometry().center()
        floating.fold_if_outside()
        assert floating.face.isVisible()
        cursor.pos.return_value=area.topLeft()-QPoint(10,10)
        with patch('desktop.QApplication.activePopupWidget',return_value=floating.session):
            floating.fold_if_outside()
            assert floating.face.isVisible()
        QTest.qWait(330)
        assert floating.tab.isVisible() and floating.geometry()==docked
    restored=Floating(ui)
    assert restored.edge==edge and restored.geometry()==docked
    restored.deleteLater()
    hover()
    drag_to(middle)
    assert floating.edge is None and floating.face.isVisible() and not floating.fold_timer.isActive()
    assert settings.value('position')==middle and not settings.contains('dockEdge')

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
for revision,expected in [(5,'≈0.25%'),(6,'待结算')]:
    settled=dict(revised,shares={'333333330':remote_share,'111111110':dict(stale,revision=5)})
    ui.render(dict(data,rows=[dict(rows[0],updated=now,started=now-4000,revision=revision),*rows[1:]],
                   network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=settled)))
    assert ui.history.table.item(0,6).text()==expected
aborted=dict(rows[0],state='interrupted',tokens=None,updated=now,started=now-4000,revision=6)
ui.render(dict(data,rows=[aborted,*rows[1:]],
               network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=settled)))
assert ui.history.table.item(0,6).text()=='≈0.25%'
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=ledger)))
assert ui.history.table.item(0,6).text()=='≈0.25%'
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=ledger,upgradeRequired=True)))
assert '升级' in ui.history.note.text() and '0.25%' not in ui.history.table.item(0,6).text()
assert '升级' in ui.history.device_status.text()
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
    from unittest.mock import Mock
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
