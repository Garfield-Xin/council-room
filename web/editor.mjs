// The OS input method owns an unfinished composition. Replacing or even
// detaching its textarea commits the phonetic text and dismisses the keyboard.
// On live updates, refresh siblings around the path from that editor to root.
// A navigation, structural change or reset always takes the normal render path.
function keepDraft(root, nextRoot, current) {
  let next=nextRoot.querySelector('#draft')
  if(!next||next.disabled||current.disabled)return false
  const path=[]
  while(current!==root){
    if(!next||current.tagName!==next.tagName||current.id!==next.id)return false
    path.push([current,next])
    current=current.parentNode
    next=next.parentNode
  }
  if(next!==nextRoot)return false
  for(const [node,incoming] of path){
    for(const key of node.getAttributeNames()){
      if(key!=='style'&&!incoming.hasAttribute(key))node.removeAttribute(key)
    }
    for(const key of incoming.getAttributeNames()){
      const value=incoming.getAttribute(key)
      if(node.getAttribute(key)!==value)node.setAttribute(key,value)
    }
    while(node.previousSibling)node.previousSibling.remove()
    while(node.nextSibling)node.nextSibling.remove()
    while(incoming.previousSibling)node.parentNode.prepend(incoming.previousSibling)
    while(incoming.nextSibling)node.parentNode.append(incoming.nextSibling)
  }
  return true
}

export function displayRoom(root,markup,id,live) {
  const current=root.querySelector('#draft')
  if(live&&root.dataset.room===id&&current&&current===document.activeElement){
    const template=document.createElement('template')
    template.innerHTML=markup
    if(keepDraft(root,template.content,current))return true
    root.replaceChildren(template.content)
  }else root.innerHTML=markup
  root.dataset.room=id
  return false
}
