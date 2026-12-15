"""Run with python3 test_controls.py and an installed Playwright Chromium."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent


def test_controls():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("TP7_CHROMIUM"))
        page = browser.new_page(has_touch=True, viewport={'width': 390, 'height': 844})
        page.set_default_timeout(3500)
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        def route(req):
            file = ROOT / req.request.url.split('?')[0].split('/')[-1]
            if file.name in {'index.html', 'app.js', 'styles.css'}:
                req.fulfill(path=file)
            else:
                req.abort()
        page.route('**/*', route)
        page.add_init_script("""
            window.usb = []; window.ble = [];
            const output = { name:'TP-7 <b>Port</b>', id:'a', state:'connected',
                send: b => usb.push(Array.from(b)) };
            window.otherUsb = [];
            window.secondPort = { ...output, id:'b', send:b => otherUsb.push(Array.from(b)) };
            window.access = { outputs:new Map([['a',output]]) };
            if (sessionStorage.getItem('twoPorts')) access.outputs.set('b', secondPort);
            Object.defineProperty(navigator,'requestMIDIAccess',{value: async () => access});
            const device = new EventTarget();
            device.name = 'TP-7';
            window.testDevice = device;
            device.gatt = {connected:false, disconnect(){
                this.connected = false;
                device.dispatchEvent(new Event('gattserverdisconnected'));
            }, async connect(){
                if (window.pauseGatt) await new Promise(resolve => window.finishGatt = resolve);
                this.connected = true;
                return {getPrimaryService:async () => ({getCharacteristic: async () =>
                    ({writeValueWithoutResponse:async b => ble.push(Array.from(b.slice(2)))})})};
            }};
            Object.defineProperty(navigator,'bluetooth',{value:{requestDevice:async()=>device}});
            if (!localStorage.getItem('tp7-control-state')) {
                localStorage.setItem('tp7-control-state',JSON.stringify({
                    cues:[2], transport:64, playmodeComp:true, pitchBend:0, loopState:'out'
                }));
            }
        """)
        page.goto('https://tp7.test/index.html')
        page.wait_for_function("document.querySelector('#control-destination').textContent==='USB'")
        assert page.evaluate('usb') == []
        assert page.locator('#log b').count() == 0
        assert page.locator('#pitch-bend').input_value() == '0'
        assert 'unknown' in page.locator('#loop-status').text_content()
        assert page.locator('.cue-btn[data-note="2"].set').count() == 1
        page.click('#cue-clear-all')
        page.reload()
        page.wait_for_function("document.querySelector('#control-destination').textContent==='USB'")
        assert page.locator('.cue-btn[data-note="2"].set').count() == 0
        assert page.locator('#app > .section:visible').count() == 8
        assert page.is_visible('#section-cue')
        page.click('[data-tab=ble]')
        assert page.locator('#control-destination').inner_text() == 'USB'
        page.click('#ble-connect-btn')
        page.wait_for_function("document.querySelector('#control-destination').textContent === 'Bluetooth'")
        assert page.evaluate('usb.length + ble.length') == 0
        page.tap('#btn-play')
        page.wait_for_function('ble.length === 2')
        assert page.evaluate('ble.slice(-2)') == [[176,18,64], [224,127,127]]
        page.tap('#btn-play')
        page.wait_for_function('ble.length === 4')
        assert page.evaluate('ble.slice(-2)') == [[176,18,64], [224,0,64]]
        page.click('#ble-disconnect-btn')
        assert page.locator('#control-destination').inner_text() == 'USB'
        assert page.evaluate('usb') == []
        page.click('#btn-rew')
        assert 'Stop' in page.locator('#transport-state').text_content()
        page.keyboard.press('Space')
        assert 'Play' in page.locator('#transport-state').text_content()
        page.keyboard.press('Space')
        assert page.evaluate('usb.slice(-6)') == [[176,18,60],[224,68,69],[176,18,64],
                                                 [224,0,64],[176,18,60],[224,68,69]]
        track2 = page.locator('.channel-strip[data-channel="2"] .mute-btn')
        page.evaluate('usb.length=0')
        track2.click()
        track2.click()
        assert page.evaluate('usb') == [[177,120,127],[177,120,0]]

        page.evaluate('usb.length=0')
        page.keyboard.down('c')
        page.keyboard.down('c')
        page.keyboard.down('c')
        page.keyboard.up('c')
        assert page.evaluate('usb') == [[176,16,127]]
        assert 'rec-active' in page.locator('#cue-rec-on').get_attribute('class')
        page.keyboard.press('c')
        assert page.evaluate('usb.slice(1)') == [[176,16,0]]
        page.locator('#cue-count').focus()
        page.keyboard.press('c')
        assert page.evaluate('usb.length') == 2
        page.locator('#cue-count').blur()

        page.evaluate('usb.length=0')
        pad = page.locator('.cue-btn[data-note="3"]')
        pad.scroll_into_view_if_needed()
        box = pad.bounding_box()
        page.mouse.move(box['x']+5, box['y']+5)
        page.mouse.down()
        page.wait_for_timeout(300)
        assert page.evaluate('usb') == [[144,3,100]]
        page.mouse.move(1, 1)
        page.mouse.up()
        assert page.evaluate('usb') == [[144,3,100],[128,3,0]]
        page.keyboard.down('1')
        page.keyboard.down('2')
        page.keyboard.down('2')
        page.evaluate("window.dispatchEvent(new Event('blur'))")
        page.keyboard.up('1')
        page.keyboard.up('2')
        assert page.evaluate('usb.slice(2)') == [[144,1,100],[144,2,100],[128,1,0],[128,2,0]]
        pad.evaluate('button => button.click()')
        assert page.evaluate('usb.slice(-2)') == [[144,3,100],[128,3,0]]
        page.mouse.move(box['x']+5, box['y']+5)
        page.mouse.down()
        pad.dispatch_event('pointercancel', {'pointerId':1, 'pointerType':'mouse'})
        page.mouse.up()
        assert page.evaluate('usb.slice(8)') == [[144,3,100],[128,3,0]]

        # Cue dots and pad count are local. Clearing dots never deletes saved markers.
        page.fill('#cue-count', '16')
        page.tap('#cue-count-apply')
        page.tap('#cue-rec-on')
        pad.tap()
        page.tap('#cue-rec-off')
        assert page.locator('.cue-btn.set').count() == 1
        assert page.evaluate('usb.slice(-4)') == [[176,16,127],[144,3,100],[128,3,0],[176,16,0]]
        before = page.evaluate('usb.length')
        page.tap('#cue-clear-all')
        assert page.evaluate('usb.length') == before
        assert page.locator('.cue-btn.set').count() == 0
        assert page.evaluate("JSON.parse(localStorage.getItem('tp7-control-state')).cues") == []
        assert page.locator('.cue-btn').count() == 16
        page.fill('#cue-count', '8')
        page.tap('#cue-count-apply')

        # Both 2x controls set pitch with the rocker released. Stop only borrows +708.
        double = page.locator('#btn-play')
        play = page.locator('#btn-stop')
        stop = page.locator('#btn-rew')
        play.tap()
        double.tap()
        assert page.evaluate('usb.slice(-2)') == [[176,18,64], [224,127,127]]
        assert double.get_attribute('aria-pressed') == 'true'
        assert page.locator('#rocker-state').inner_text() == 'x2.00'
        assert page.locator('.pitch-scale .current').get_attribute('data-pitch') == '8191'
        play.tap()
        assert page.evaluate('usb.slice(-2)') == [[176,18,64], [224,127,127]]
        stop.tap()
        assert page.evaluate('usb.slice(-2)') == [[176,18,60], [224,68,69]]
        assert page.locator('#pitch-value').inner_text() == 'On next Play'
        before = page.evaluate('usb.length')
        page.tap('.pitch-preset[data-pitch="4096"]')
        assert page.evaluate('usb.length') == before
        page.keyboard.press('Space')
        assert page.evaluate('usb.slice(-2)') == [[176,18,64], [224,0,96]]
        page.tap('.pitch-preset[data-pitch="8191"]')
        assert page.evaluate('usb.slice(-2)') == [[176,18,64], [224,127,127]]
        double.tap()
        assert page.evaluate('usb.slice(-2)') == [[176,18,64], [224,0,64]]
        assert double.get_attribute('aria-pressed') == 'false'

        # Held notes always finish on the route that received Note On.
        page.evaluate('usb.length=0; ble.length=0')
        page.keyboard.down('4')
        page.click('#ble-connect-btn')
        page.keyboard.up('4')
        assert page.evaluate('usb') == [[144,4,100],[128,4,0]]
        track2.click()
        track2.click()
        page.keyboard.down('5')
        page.click('#ble-disconnect-btn')
        page.keyboard.up('5')
        page.wait_for_function('ble.length === 4')
        assert page.evaluate('ble') == [[177,120,127],[177,120,0],[144,5,100],[128,5,0]]

        page.evaluate("sessionStorage.setItem('twoPorts','yes')")
        page.reload()
        assert page.locator('#midi-output').input_value() == ''
        assert page.locator('#control-destination').inner_text() == 'Offline'
        assert page.is_disabled('#cue-rec-on')
        page.keyboard.press('c')
        pad.tap()
        assert page.locator('.cue-btn.set').count() == 0
        assert 'Connect' in page.locator('#cue-status').inner_text()
        picker = page.locator('#midi-output')
        picker.select_option('a')
        page.click('#connect-btn')
        assert '(a)' in page.locator('#status-text').inner_text()
        picker.select_option('b')
        track2.click()
        assert page.evaluate('usb.length') == 1 and page.evaluate('otherUsb.length') == 0
        page.click('#refresh-btn')
        assert picker.input_value() == 'a'
        picker.select_option('b')
        page.keyboard.down('2')
        page.click('#connect-btn')
        page.keyboard.up('2')
        assert page.evaluate('usb.slice(-2)') == [[144,2,100],[128,2,0]]
        assert '(b)' in page.locator('#status-text').inner_text()
        track2.click()
        assert page.evaluate('otherUsb.length') == 1
        page.keyboard.down('3')
        page.evaluate("secondPort.state='disconnected'; access.outputs.delete('b'); access.onstatechange()")
        page.keyboard.up('3')
        track2.click()
        assert page.locator('#control-destination').inner_text() == 'Offline'
        assert page.evaluate('otherUsb.slice(1)') == [[144,3,100]]
        assert page.evaluate('usb.length') == 3
        # Manually choosing USB supersedes a Bluetooth connection still in progress.
        page.click('.conn-tab[data-tab="ble"]')
        page.evaluate('window.pauseGatt = true')
        page.click('#ble-connect-btn')
        page.wait_for_function("typeof window.finishGatt === 'function'")
        page.click('.conn-tab[data-tab="usb"]')
        picker.select_option('a')
        page.click('#connect-btn')
        page.evaluate('finishGatt()')
        page.wait_for_function("!document.getElementById('ble-connect-btn').disabled")
        assert 'USB:' in page.locator('#status-text').inner_text()
        before = page.evaluate('usb.length')
        track2.click()
        assert page.evaluate('usb.length') == before + 1
        assert page.evaluate('!testDevice.gatt.connected')
        assert page.locator('#control-destination').inner_text() == 'USB'

        # A slider keeps its arrow keys and also allows transport and cue shortcuts.
        page.click('#btn-stop')
        slider = page.locator('.vol-slider').first
        slider.focus()
        page.evaluate('usb.length = 0')
        page.keyboard.press('Space')
        page.keyboard.press('3')
        assert page.evaluate('usb') == [[176,18,60],[224,68,69],[144,3,100],[128,3,0]]
        page.keyboard.press('ArrowLeft')
        assert page.evaluate('usb.at(-1).slice(0,2)') == [176,7]

        # Clicking the checkbox label returns Space to transport. Tabbing to the
        # same checkbox preserves native Space activation.
        box = page.locator('#playmode-comp')
        page.locator('label:has(#playmode-comp) span').click()
        assert not box.is_checked()
        assert '0 releases the rocker' in page.locator('#playmode-help').inner_text()
        page.evaluate('usb.length = 0')
        page.keyboard.press('Space')
        assert page.evaluate('usb') == [[176,18,64]]
        box.focus()
        page.keyboard.press('Space')
        assert box.is_checked()
        assert 'Stop holds the tape' in page.locator('#playmode-help').inner_text()
        assert page.evaluate('usb.slice(1)') == [[224,0,64]]
        assert box.evaluate('element => element === document.activeElement')

        # Off sends rocker position alone. Playback Stop also sends pitch compensation.
        page.tap('label:has(#playmode-comp) span')
        page.evaluate('usb.length=0')
        page.tap('.rocker-preset[data-val="60"]')
        page.tap('.rocker-preset[data-val="64"]')
        assert page.evaluate('usb') == [[176,18,60], [176,18,64]]
        page.tap('label:has(#playmode-comp) span')
        page.tap('#btn-rew')
        assert page.evaluate('usb.slice(-2)') == [[176,18,60], [224,68,69]]

        # Swiping a pad holds one cue and keeps the page still. Swiping the
        # neighboring heading scrolls the page without sending another cue.
        cdp = page.context.new_cdp_session(page)
        for target, should_scroll in [(pad, False), (page.locator('#section-cue h2'), True)]:
            target.evaluate("el => el.scrollIntoView({block:'center'})")
            bounds = target.bounding_box()
            start = page.evaluate('window.scrollY')
            page.evaluate('usb.length = 0')
            cdp.send('Input.synthesizeScrollGesture', {
                'x': bounds['x'] + bounds['width'] / 2,
                'y': bounds['y'] + bounds['height'] / 2,
                'yDistance': -180, 'gestureSourceType': 'touch', 'speed': 500,
            })
            if should_scroll:
                page.wait_for_function('y => window.scrollY > y', arg=start)
                assert page.evaluate('usb') == []
            else:
                assert page.evaluate('window.scrollY') == start
                assert page.evaluate('usb') == [[144,3,100],[128,3,0]]
        # Touch controls, layout changes and the help dialog must stay usable on
        # small screens. Navigation, the dialog and editing send no MIDI.
        page.evaluate('usb.length = 0')
        page.tap('#hotkey-btn')
        page.keyboard.press('3')
        page.keyboard.press('c')
        page.keyboard.press('i')
        page.keyboard.press('Escape')
        assert page.is_hidden('#hotkey-popup')
        page.tap('#edit-layout-toggle')
        assert page.locator('.section-reorder:visible').count() == 8
        assert page.locator('#app input:visible, #app select:visible').count() == 0
        page.tap('#section-cue .move-up')
        page.tap('#edit-layout-toggle')
        assert page.evaluate('usb') == []
        page.reload()
        assert page.locator('#app > .section').first.get_attribute('id') == 'section-cue'
        page.tap('.conn-tab[data-tab=ble]')
        page.tap('#ble-connect-btn')
        page.wait_for_function("document.querySelector('#control-destination').textContent === 'Bluetooth'")
        assert page.evaluate('usb.length + ble.length') == 0
        for width, height in [(320, 568), (390, 844), (844, 390), (1280, 800)]:
            page.set_viewport_size({'width':width, 'height':height})
            page.evaluate('window.scrollTo(0, document.body.scrollHeight)')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert page.locator('header').bounding_box()['height'] <= 64
            assert page.locator('.transport-btn').evaluate_all("""buttons => buttons.every(btn => {
                const r = btn.getBoundingClientRect();
                return r.top >= 0 && r.bottom <= innerHeight && r.width >= 40 &&
                    btn.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            })""")
            if width <= 390:
                assert page.locator('footer').bounding_box()['y'] < page.locator('.transport-dock').bounding_box()['y']
            assert page.locator('.cue-btn').evaluate_all(
                'buttons => buttons.length === 8 && buttons.every(btn => btn.offsetHeight >= 44)')
        page.set_viewport_size({'width':390, 'height':844})
        page.fill('#cue-count', '')
        page.tap('#cue-count-apply')
        assert page.locator('.cue-btn').count() == 8
        page.fill('#cue-count', '128')
        page.press('#cue-count', 'Enter')
        assert page.locator('.cue-btn').count() == 128
        assert page.locator('.cue-bank').count() == 15
        page.tap('.cue-btn[data-note="127"]')
        page.wait_for_function('ble.length === 2')
        assert page.evaluate('ble.slice(-2)') == [[144,127,100],[128,127,0]]
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    test_controls()
    print('USB/BLE controls passed')
