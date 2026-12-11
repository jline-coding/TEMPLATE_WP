import bs from 'browser-sync';
const create=bs.create.bind(bs);
bs.create=(...args)=>{const instance=create(...args);const init=instance.init.bind(instance);
instance.init=(opts)=>init({...opts,open:false,online:false,listen:'127.0.0.1'},()=>console.log('TEST_READY='+opts.port));return instance;};